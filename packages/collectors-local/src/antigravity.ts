import fs from 'node:fs';
import path from 'node:path';
import {
  CollectorResultSchema,
  FUTURE_SKEW_MS,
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
  failedRead,
  forEachJsonLine,
  inSlice,
  parseTimestampMs,
  pathExists,
  walkFiles,
  type DiscoveredFile,
  type MonthSlice,
} from './fs-utils.js';

const LOOKBACK_DAYS_WITH_BUFFER = 32;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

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
  // None there is no chat; one that could not be read is a failed read (the history backfill waits for it).
  const chats = await fs.promises.readdir(root, { withFileTypes: true }).catch((err: unknown) => (failedRead(err), []));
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

/** Antigravity's brain folders on this PC: agy's own and Orca's per-chat ones, those that exist. */
async function antigravityBrainDirs(options: LocalCollectorOptions & { platform?: NodeJS.Platform }): Promise<string[]> {
  const candidates = [
    path.join(options.homeDir, '.gemini', 'antigravity-cli', 'brain'),
    path.join(options.homeDir, '.gemini', 'antigravity', 'brain'),
    ...(await orcaChatBrainDirs(options.homeDir, options.platform)),
  ];
  const dirs: string[] = [];
  for (const dir of candidates) if (await pathExists(dir)) dirs.push(dir);
  return dirs;
}

export type Transcript = DiscoveredFile & { conversation: string | undefined };

/** Transcripts written since `minMtimeMs`, with their conversation (the folder under `brain/`). */
async function transcriptsSince(dirs: string[], minMtimeMs: number): Promise<Transcript[]> {
  const files: Transcript[] = [];
  for (const dir of dirs) {
    const found = await walkFiles(dir, isTranscript, { maxDepth: 5, minMtimeMs });
    files.push(...found.map((f) => ({ ...f, conversation: path.relative(dir, f.fullPath).split(path.sep)[0] })));
  }
  return files;
}

const stampOf = (obj: Record<string, unknown>): number | null => parseTimestampMs(obj.created_at) ?? parseTimestampMs(obj.timestamp);

/** The key that names a token line's step, the same in every copy of it: its number, else its time and tokens (null: neither). */
function stepKeyOf(obj: Record<string, unknown>, conversation: string | undefined, stamp: number | null): string | null {
  if (typeof obj.step_index === 'number') return `${conversation}\nstep:${obj.step_index}`;
  if (stamp === null) return null;
  const n = (f: string) => asFiniteNonNegativeInt(obj[f]);
  return `${conversation}\nat:${stamp}:${n('input_tokens')}:${n('output_tokens')}:${n('cache_read_tokens')}:${n('cache_creation_tokens')}`;
}

/** Every counted step of these transcripts, and the keys that name the step itself (so it can be remembered). */
async function countSteps(transcriptFiles: Transcript[], slice?: MonthSlice): Promise<{ counted: Map<string, TokenUsageRecord>; kept: Set<string> }> {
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

      const stamp = stampOf(obj);
      // A line without a step number is the same step in another file when its time and tokens match.
      const stepKey = stepKeyOf(obj, file.conversation, stamp);
      const key = stepKey ?? `${file.fullPath}\nline:${lineKey}`;
      // A step with no time takes its log's. The history backfill counts only steps with a time of their
      // own, a month at a time, newest first: one a sync may send (antigravityHeldSteps) or already counted
      // in a newer month is not counted again, so a step counts once, its newest copy.
      if (slice && stamp === null) return;
      if (!inSlice(slice, file.fullPath, stamp ?? Math.round(file.mtimeMs))) return;
      if (counted.has(key) || (stepKey && slice?.steps.has(stepKey))) {
        return;
      }
      if (stepKey) {
        kept.add(stepKey);
        slice?.steps.add(stepKey);
      }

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

  return { counted, kept };
}

/** The steps a sync counts: those of these transcripts, written since `minMtimeMs`, and those remembered of ones gone since. */
async function syncSteps(transcriptFiles: Transcript[], homeDir: string, minMtimeMs: number) {
  const { counted, kept } = await countSteps(transcriptFiles);
  // Steps whose files are gone (Orca deletes a chat's folder with the chat) stay counted: spent is spent.
  // A step counted twice before (#323) was one key all along, so that correction still lowers an hour.
  const remembered = readSteps(homeDir);
  for (const [key, step] of Object.entries(remembered)) {
    if (!counted.has(key) && step[0] >= minMtimeMs) counted.set(key, fromStep(step));
  }
  return { counted, kept, remembered };
}

/**
 * The steps of these transcripts the history backfill counts no copy of (history.ts, MonthSlice.steps),
 * as a sync may send them by the hour, now or later:
 * - those this PC's sync sends now (collectAntigravityLocal, of the transcripts written in its 32 days);
 * - those with a copy that has no time of its own: a sync dates it by its log, so it moves to the day that
 *   log is written again (a chat that goes on, or a copy on another PC);
 * - those with a copy timed past the sync's minute of clock skew (core FUTURE_SKEW_MS): sent once its hour comes.
 */
export async function antigravityHeldSteps(files: Transcript[], homeDir: string, nowMs: number): Promise<Set<string>> {
  const minMtimeMs = nowMs - LOOKBACK_DAYS_WITH_BUFFER * DAY_MS;
  const { counted } = await syncSteps(files.filter((f) => f.mtimeMs >= minMtimeMs), homeDir, minMtimeMs);
  // core aggregateHourlyTokenBuckets: 31 days of hours, from a whole hour, up to a minute ahead.
  const firstHourMs = Math.floor((nowMs - 31 * DAY_MS) / HOUR_MS) * HOUR_MS;
  const held = new Set([...counted].filter(([, r]) => r.timestampMs >= firstHourMs && r.timestampMs <= nowMs + FUTURE_SKEW_MS).map(([key]) => key));
  for (const file of files) {
    await forEachJsonLine(file.fullPath, (obj) => {
      const stamp = stampOf(obj);
      if (stamp !== null && stamp <= nowMs + FUTURE_SKEW_MS) return;
      const key = stepKeyOf(obj, file.conversation, stamp);
      if (key) held.add(key);
    }, { keep: tokenLine });
  }
  return held;
}

/** Antigravity transcripts written since `sinceMs` (the history backfill, history.ts). */
export const antigravityLogFiles = async (options: LocalCollectorOptions & { platform?: NodeJS.Platform }, sinceMs: number): Promise<Transcript[]> =>
  transcriptsSince(await antigravityBrainDirs(options), sinceMs);

/** One month of these transcripts' token records (the history backfill): read only, nothing remembered. */
export const readAntigravityFiles = async (files: Transcript[], slice: MonthSlice): Promise<TokenUsageRecord[]> => [...(await countSteps(files, slice)).counted.values()];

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
  const existingDirs = await antigravityBrainDirs(options);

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
  const transcriptFiles = await transcriptsSince(existingDirs, minMtimeMs);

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

  const { counted, kept, remembered } = await syncSteps(transcriptFiles, options.homeDir, minMtimeMs);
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
