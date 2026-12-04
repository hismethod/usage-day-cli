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
import { asFiniteNonNegativeInt, parseTimestampMs, pathExists, walkFiles } from './fs-utils.js';

/**
 * Token counts from other coding agents' local logs, filed on the card of the service whose model
 * answered (OpenCode on Claude adds to the Claude card). Read-only, numbers and model ids only:
 * prompts, file paths and the request text these files also hold are never copied. A tool that
 * is not installed is one `unavailable` result, no error.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const LOOKBACK_DAYS_WITH_BUFFER = 32;

export type ServiceGroup = 'claude' | 'chatgpt' | 'gemini' | 'grok';

/** Which subscription's card a model's tokens belong on; null for models of other vendors. */
export function modelServiceGroup(model: string, provider = ''): ServiceGroup | null {
  const id = `${provider}/${model}`.toLowerCase();
  if (/claude|anthropic/.test(id)) return 'claude';
  if (/gemini|google|vertex/.test(id)) return 'gemini';
  // xAI: `grok-code-fast-1`, `xai/grok-4`, OpenRouter's `x-ai/grok-4`.
  if (/grok|(^|[/:])x-?ai([/:]|$)/.test(id)) return 'grok';
  if (/openai|chatgpt|codex|(^|[/:])(gpt|o\d)/.test(id)) return 'chatgpt';
  return null;
}

type GroupedRecord = TokenUsageRecord & { group: ServiceGroup };

function groupedResults(
  tool: { id: string; name: string },
  records: GroupedRecord[],
  filesScanned: number,
  options: LocalCollectorOptions,
  nowMs: number,
  emptyReason: string,
): CollectorResult[] {
  const byGroup = new Map<ServiceGroup, GroupedRecord[]>();
  for (const record of records) byGroup.set(record.group, [...(byGroup.get(record.group) ?? []), record]);
  if (byGroup.size === 0) {
    return [
      CollectorResultSchema.parse({
        providerId: tool.id,
        sourceType: 'cli',
        status: 'unavailable',
        reason: emptyReason,
        diagnostics: { filesScanned, recordsParsed: 0, metricsAvailable: [], metricsMissing: ['tokens'] },
      }),
    ];
  }
  return [...byGroup].map(([group, items]) => {
    const tokenRecords = items.map(({ group: _group, ...record }) => record);
    const hourlyBuckets = aggregateHourlyTokenBuckets(tokenRecords, { nowMs, costBasis: 'api_equivalent' });
    const modelDays = aggregateModelDays(tokenRecords, { nowMs });
    return CollectorResultSchema.parse({
      providerId: `${tool.id}_${group}`,
      sourceType: 'cli',
      status: 'ok',
      snapshot: {
        providerId: `${tool.id}_${group}`,
        providerGroup: group,
        displayName: tool.name,
        sourceType: 'cli',
        windows: [],
        tokens: aggregateTokenRecords(tokenRecords, {
          nowMs,
          costBasis: 'api_equivalent',
          timezone: options.timezone,
          tzOffsetMinutes: options.tzOffsetMinutes,
          todayStartMs: options.todayStartMs,
        }),
        ...(hourlyBuckets.length > 0 ? { hourlyBuckets } : {}),
        ...(modelDays.length > 0 ? { modelDays } : {}),
        updatedAt: Math.max(...tokenRecords.map((r) => r.timestampMs)),
      },
      diagnostics: {
        filesScanned,
        recordsParsed: tokenRecords.length,
        metricsAvailable: ['tokens_today', 'tokens_7d', 'tokens_30d', 'hourly_buckets', 'api_equivalent_cost_usd'],
        metricsMissing: ['subscription_percent', 'resets_at'],
      },
    });
  });
}

async function readJsonFile(file: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

const safeModel = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 && value.length <= 64 ? value : null;

/**
 * OpenCode (`$XDG_DATA_HOME/opencode/storage/message/<session>/<message>.json`, default
 * `~/.local/share`): one JSON file per message, with `modelID`, `providerID`, `time.created`
 * and `tokens { input, output, reasoning, cache { read, write } }`.
 * shortcut: the JSON file storage only; a SQLite-only OpenCode install reports "no messages".
 */
export async function collectOpenCodeLocal(options: LocalCollectorOptions): Promise<CollectorResult[]> {
  const nowMs = options.nowMs ?? Date.now();
  const dataHome = options.env?.XDG_DATA_HOME?.trim() || path.join(options.homeDir, '.local', 'share');
  const storage = path.join(dataHome, 'opencode', 'storage');
  const tool = { id: 'opencode', name: 'OpenCode' };
  if (!(await pathExists(storage))) return groupedResults(tool, [], 0, options, nowMs, 'opencode_storage_not_found');

  const minMtimeMs = nowMs - LOOKBACK_DAYS_WITH_BUFFER * DAY_MS;
  const files = await walkFiles(
    storage,
    (name, fullPath) => name.endsWith('.json') && path.relative(storage, fullPath).split(path.sep).includes('message'),
    { maxDepth: 4, minMtimeMs },
  );
  const records: GroupedRecord[] = [];
  for (const file of files) {
    const msg = (await readJsonFile(file.fullPath)) as Record<string, unknown> | null;
    if (!msg || msg.role !== 'assistant') continue;
    const model = safeModel(msg.modelID);
    const group = model ? modelServiceGroup(model, typeof msg.providerID === 'string' ? msg.providerID : '') : null;
    const tokens = msg.tokens as { input?: unknown; output?: unknown; reasoning?: unknown; cache?: { read?: unknown; write?: unknown } } | null;
    if (!model || !group || !tokens || typeof tokens !== 'object') continue;
    const record = {
      inputTokens: asFiniteNonNegativeInt(tokens.input),
      outputTokens: asFiniteNonNegativeInt(tokens.output) + asFiniteNonNegativeInt(tokens.reasoning),
      cacheReadTokens: asFiniteNonNegativeInt(tokens.cache?.read),
      cacheCreationTokens: asFiniteNonNegativeInt(tokens.cache?.write),
    };
    if (record.inputTokens + record.outputTokens + record.cacheReadTokens + record.cacheCreationTokens === 0) continue;
    const time = msg.time as { created?: unknown } | null;
    records.push({ ...record, group, model, timestampMs: parseTimestampMs(time?.created) ?? Math.round(file.mtimeMs) });
  }
  return groupedResults(tool, records, files.length, options, nowMs, 'opencode_no_assistant_messages');
}

/** VS Code-family editors whose `globalStorage` may hold Cline or Roo Code task folders. */
const EDITORS = ['Code', 'Code - Insiders', 'Cursor', 'Windsurf', 'VSCodium'];
const CLINE_EXTENSIONS = ['saoudrizwan.claude-dev', 'rooveterinaryinc.roo-cline'];

export function clineTaskDirs(homeDir: string, platform: NodeJS.Platform = process.platform): string[] {
  const base =
    platform === 'darwin'
      ? path.join(homeDir, 'Library', 'Application Support')
      : platform === 'win32'
        ? path.join(homeDir, 'AppData', 'Roaming')
        : path.join(homeDir, '.config');
  return EDITORS.flatMap((editor) =>
    CLINE_EXTENSIONS.map((ext) => path.join(base, editor, 'User', 'globalStorage', ext, 'tasks')),
  );
}

/**
 * Cline / Roo Code (`<editor>/User/globalStorage/<extension>/tasks/<task>/`): `ui_messages.json`
 * has one `api_req_started` per request whose `text` is JSON with `tokensIn`, `tokensOut`,
 * `cacheReads`, `cacheWrites`; `task_metadata.json` says which model was in use from when
 * (`model_usage[] { ts, model_id, model_provider_id }`). A request whose model is unknown is
 * skipped rather than guessed. Only those numbers are read: the `request` text is never kept.
 */
export async function collectClineLocal(
  options: LocalCollectorOptions & { platform?: NodeJS.Platform },
): Promise<CollectorResult[]> {
  const nowMs = options.nowMs ?? Date.now();
  const tool = { id: 'cline', name: 'Cline' };
  const roots: string[] = [];
  for (const dir of clineTaskDirs(options.homeDir, options.platform)) if (await pathExists(dir)) roots.push(dir);
  if (roots.length === 0) return groupedResults(tool, [], 0, options, nowMs, 'cline_tasks_not_found');

  const minMtimeMs = nowMs - LOOKBACK_DAYS_WITH_BUFFER * DAY_MS;
  const uiFiles = (
    await Promise.all(roots.map((root) => walkFiles(root, (name) => name === 'ui_messages.json', { maxDepth: 1, minMtimeMs })))
  ).flat();
  const records: GroupedRecord[] = [];
  for (const file of uiFiles) {
    const meta = (await readJsonFile(path.join(path.dirname(file.fullPath), 'task_metadata.json'))) as {
      model_usage?: Array<{ ts?: unknown; model_id?: unknown; model_provider_id?: unknown }>;
    } | null;
    const models = (Array.isArray(meta?.model_usage) ? meta.model_usage : [])
      .map((u) => ({ ts: typeof u?.ts === 'number' ? u.ts : 0, model: safeModel(u?.model_id), provider: typeof u?.model_provider_id === 'string' ? u.model_provider_id : '' }))
      .filter((u): u is { ts: number; model: string; provider: string } => u.model !== null)
      .sort((a, b) => a.ts - b.ts);
    if (models.length === 0) continue;

    const messages = await readJsonFile(file.fullPath);
    for (const entry of Array.isArray(messages) ? (messages as Array<Record<string, unknown>>) : []) {
      if (entry?.say !== 'api_req_started' || typeof entry.text !== 'string') continue;
      let info: Record<string, unknown>;
      try {
        info = JSON.parse(entry.text) as Record<string, unknown>;
      } catch {
        continue;
      }
      const record = {
        inputTokens: asFiniteNonNegativeInt(info.tokensIn),
        outputTokens: asFiniteNonNegativeInt(info.tokensOut),
        cacheReadTokens: asFiniteNonNegativeInt(info.cacheReads),
        cacheCreationTokens: asFiniteNonNegativeInt(info.cacheWrites),
      };
      if (record.inputTokens + record.outputTokens + record.cacheReadTokens + record.cacheCreationTokens === 0) continue;
      const timestampMs = parseTimestampMs(entry.ts) ?? Math.round(file.mtimeMs);
      // The model switched to last before this request (or the task's first one).
      const used = [...models].reverse().find((m) => m.ts <= timestampMs) ?? models[0]!;
      const group = modelServiceGroup(used.model, used.provider);
      if (group) records.push({ ...record, group, model: used.model, timestampMs });
    }
  }
  return groupedResults(tool, records, uiFiles.length, options, nowMs, 'cline_no_token_usage');
}
