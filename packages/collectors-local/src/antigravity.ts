import fs from 'node:fs';
import path from 'node:path';
import {
  CollectorResultSchema,
  aggregateHourlyTokenBuckets,
  aggregateModelDays,
  aggregateTokenRecords,
  type CollectorResult,
  type TokenUsageRecord,
} from '@ai-usage-widget/core';
import type { LocalCollectorOptions } from './claude-code.js';
import {
  appDataDir,
  asFiniteNonNegativeInt,
  forEachJsonLine,
  parseTimestampMs,
  pathExists,
  walkFiles,
} from './fs-utils.js';

const LOOKBACK_DAYS_WITH_BUFFER = 32;
const DAY_MS = 24 * 60 * 60 * 1000;

const TOKEN_FIELDS = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_creation_tokens'] as const;

/** A transcript step with token counts, only the fields read below (a live sync keeps just these). */
function tokenLine(obj: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!TOKEN_FIELDS.some((f) => asFiniteNonNegativeInt(obj[f]) > 0)) return undefined;
  const { step_index, created_at, timestamp, model } = obj;
  return { ...Object.fromEntries(TOKEN_FIELDS.map((f) => [f, obj[f]])), step_index, created_at, timestamp, model };
}

/**
 * Orca runs each Antigravity chat as `agy acp --app-data-dir <Orca data>/agy-sessions/<chat>`, so
 * those conversations never reach ~/.gemini (Orca antigravity-session-store.ts).
 */
async function orcaChatBrainDirs(homeDir: string, platform?: NodeJS.Platform): Promise<string[]> {
  const root = path.join(appDataDir(homeDir, platform), 'orca', 'agy-sessions');
  const chats = await fs.promises.readdir(root, { withFileTypes: true }).catch(() => []);
  return chats.filter((c) => c.isDirectory()).map((c) => path.join(root, c.name, 'brain'));
}

/** Newer agy also splits a transcript into `logs/chunks/transcript/<n>.jsonl`, the same lines. */
const isTranscript = (name: string, fullPath: string) =>
  name === 'transcript.jsonl' ||
  (name.endsWith('.jsonl') &&
    path.basename(path.dirname(fullPath)) === 'transcript' &&
    path.basename(path.dirname(path.dirname(fullPath))) === 'chunks');

/** A counted step as this PC keeps it: time, input, output, cache read, cache creation, model, model guessed. */
type Step = [number, number, number, number, number, string, 1?];
const stepsFile = (homeDir: string) => path.join(homeDir, '.ai-usage-widget', 'cache', 'antigravity-steps.json');
const toStep = (r: TokenUsageRecord): Step => {
  const step: Step = [r.timestampMs, r.inputTokens, r.outputTokens, r.cacheReadTokens ?? 0, r.cacheCreationTokens ?? 0, r.model ?? 'gemini-4'];
  if (r.modelGuessed) step.push(1);
  return step;
};
const fromStep = ([timestampMs, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens, model, guessed]: Step): TokenUsageRecord =>
  ({ timestampMs, model, ...(guessed ? { modelGuessed: true } : {}), inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens });
const isStep = (s: unknown): s is Step =>
  Array.isArray(s) && s.length >= 6 && s.slice(0, 5).every((n) => Number.isSafeInteger(n) && n >= 0) && typeof s[5] === 'string';

function readSteps(homeDir: string): Record<string, Step> {
  try {
    const raw = JSON.parse(fs.readFileSync(stepsFile(homeDir), 'utf8')) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(raw).filter((entry): entry is [string, Step] => isStep(entry[1])));
  } catch {
    return {};
  }
}

/** Only when something changed; a home that cannot be written just keeps counting what is on disk. */
function writeSteps(homeDir: string, steps: Record<string, Step>, before: Record<string, Step>): void {
  const keys = Object.keys(steps);
  if (keys.length === Object.keys(before).length && keys.every((k) => JSON.stringify(steps[k]) === JSON.stringify(before[k]))) return;
  try {
    const file = stepsFile(homeDir);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(steps), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  } catch {
    // shortcut: a step whose file is deleted while this home is unwritable is lost; fine for a read-only home.
  }
}

/**
 * Read-only local collector for Antigravity (`brain/<id>/.system_generated/logs/transcript.jsonl` under
 * `~/.gemini/antigravity-cli` and Orca's per-chat folders). A conversation Orca copies or moves between
 * them, or one in both a transcript and its chunks, counts each step once.
 *
 * Privacy & security guarantee:
 * - Reads ONLY documented local transcript metadata fields (`created_at`, `model`, `input_tokens`,
 *   `cache_read_tokens`, `cache_creation_tokens`, `output_tokens`, `step_index`).
 * - Completely ignores conversation `content`, `thinking`, `tool_calls`, and `media`.
 * - Does NOT contact or bypass any local daemon or internal RPC service.
 */
export async function collectAntigravityLocal(
  options: LocalCollectorOptions & { platform?: NodeJS.Platform },
): Promise<CollectorResult> {
  const nowMs = options.nowMs ?? Date.now();
  const candidateBrainDirs = [
    path.join(options.homeDir, '.gemini', 'antigravity-cli', 'brain'),
    path.join(options.homeDir, '.gemini', 'antigravity', 'brain'),
    ...(await orcaChatBrainDirs(options.homeDir, options.platform)),
  ];

  const existingDirs: string[] = [];
  for (const dir of candidateBrainDirs) {
    if (await pathExists(dir)) {
      existingDirs.push(dir);
    }
  }

  if (existingDirs.length === 0) {
    return CollectorResultSchema.parse({
      providerId: 'antigravity',
      sourceType: 'cli',
      status: 'unavailable',
      reason: 'antigravity_brain_dir_not_found',
      diagnostics: {
        filesScanned: 0,
        recordsParsed: 0,
        metricsAvailable: [],
        metricsMissing: ['tokens', 'subscription_percent', 'resets_at'],
      },
    });
  }

  const minMtimeMs = nowMs - LOOKBACK_DAYS_WITH_BUFFER * DAY_MS;
  const transcriptFiles = [];
  for (const dir of existingDirs) {
    const found = await walkFiles(dir, isTranscript, { maxDepth: 5, minMtimeMs });
    // The conversation id is the folder under `brain/`.
    transcriptFiles.push(...found.map((f) => ({ ...f, conversation: path.relative(dir, f.fullPath).split(path.sep)[0] })));
  }

  if (transcriptFiles.length === 0) {
    return CollectorResultSchema.parse({
      providerId: 'antigravity',
      sourceType: 'cli',
      status: 'unavailable',
      reason: 'antigravity_no_recent_transcripts',
      diagnostics: {
        filesScanned: 0,
        recordsParsed: 0,
        metricsAvailable: [],
        metricsMissing: ['tokens', 'subscription_percent', 'resets_at'],
      },
    });
  }

  // One record per step, wherever it is written: Orca's copies of a conversation, its transcript and chunks.
  const counted = new Map<string, TokenUsageRecord>();
  const kept = new Set<string>(); // keys that name the step itself, so it can be remembered
  for (const file of transcriptFiles) {
    await forEachJsonLine(file.fullPath, (obj, lineKey) => {
      const inputTokens = asFiniteNonNegativeInt(obj.input_tokens);
      const outputTokens = asFiniteNonNegativeInt(obj.output_tokens);
      const cacheReadTokens = asFiniteNonNegativeInt(obj.cache_read_tokens);
      const cacheCreationTokens = asFiniteNonNegativeInt(obj.cache_creation_tokens);

      if (inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens === 0) {
        return;
      }

      const stamp = parseTimestampMs(obj.created_at) ?? parseTimestampMs(obj.timestamp);
      // A line without a step number is the same step in another file when its time and tokens match.
      const stepKey =
        typeof obj.step_index === 'number'
          ? `${file.conversation}\nstep:${obj.step_index}`
          : stamp !== null
            ? `${file.conversation}\nat:${stamp}:${inputTokens}:${outputTokens}:${cacheReadTokens}:${cacheCreationTokens}`
            : null;
      const key = stepKey ?? `${file.fullPath}\nline:${lineKey}`;
      if (counted.has(key)) {
        return;
      }
      if (stepKey) kept.add(stepKey);

      const named = typeof obj.model === 'string' && obj.model.length <= 64;

      counted.set(key, {
        timestampMs: stamp ?? Math.round(file.mtimeMs),
        // A transcript without a model is priced as Gemini but counted per model as unknown (#252).
        model: named ? (obj.model as string) : 'gemini-4',
        ...(named ? {} : { modelGuessed: true }),
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheCreationTokens,
      });
    }, { keep: tokenLine });
  }

  // Steps whose files are gone (Orca deletes a chat's folder with the chat) stay counted: spent is spent.
  // A step counted twice before (#323) was one key all along, so that correction still lowers an hour.
  const remembered = readSteps(options.homeDir);
  for (const [key, step] of Object.entries(remembered)) {
    if (!counted.has(key) && step[0] >= minMtimeMs) counted.set(key, fromStep(step));
  }
  const keep: Record<string, Step> = {};
  for (const [key, record] of counted) {
    if ((kept.has(key) || key in remembered) && record.timestampMs >= minMtimeMs) keep[key] = toStep(record);
  }
  writeSteps(options.homeDir, keep, remembered);

  const records = [...counted.values()];
  const latestTimestampMs = records.reduce((latest, r) => Math.max(latest, r.timestampMs), 0);

  if (records.length === 0) {
    return CollectorResultSchema.parse({
      providerId: 'antigravity',
      sourceType: 'cli',
      status: 'unavailable',
      reason: 'antigravity_no_token_records_in_transcripts',
      diagnostics: {
        filesScanned: transcriptFiles.length,
        recordsParsed: 0,
        metricsAvailable: [],
        metricsMissing: ['tokens', 'subscription_percent', 'resets_at'],
      },
    });
  }

  const tokens = aggregateTokenRecords(records, {
    nowMs,
    costBasis: 'api_equivalent',
    timezone: options.timezone,
    tzOffsetMinutes: options.tzOffsetMinutes,
    todayStartMs: options.todayStartMs,
  });
  const hourlyBuckets = aggregateHourlyTokenBuckets(records, {
    nowMs,
    costBasis: 'api_equivalent',
  });
  const modelDays = aggregateModelDays(records, { nowMs });
  const updatedAt =
    latestTimestampMs > 0 ? latestTimestampMs : Math.round(transcriptFiles[0]!.mtimeMs);

  return CollectorResultSchema.parse({
    providerId: 'antigravity',
    sourceType: 'cli',
    status: 'ok',
    snapshot: {
      providerId: 'antigravity',
      providerGroup: 'antigravity',
      displayName: 'Antigravity',
      sourceType: 'cli',
      windows: [],
      tokens,
      ...(hourlyBuckets.length > 0 ? { hourlyBuckets } : {}),
      ...(modelDays.length > 0 ? { modelDays } : {}),
      updatedAt,
    },
    diagnostics: {
      filesScanned: transcriptFiles.length,
      recordsParsed: records.length,
      metricsAvailable: [
        'tokens_today',
        'tokens_7d',
        'tokens_30d',
        'hourly_buckets',
        'api_equivalent_cost_usd',
      ],
      metricsMissing: ['subscription_percent', 'resets_at'],
    },
  });
}
