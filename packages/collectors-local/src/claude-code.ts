import fs from 'node:fs';
import path from 'node:path';
import {
  CollectorResultSchema,
  aggregateHourlyTokenBuckets,
  aggregateModelDays,
  aggregateTokenRecords,
  type CollectorResult,
  type TimezoneOptions,
  type TokenUsageRecord,
} from '@ai-usage-widget/core';
import {
  asFiniteNonNegativeInt,
  forEachJsonLine,
  inSlice,
  parseTimestampMs,
  pathExists,
  walkFiles,
  type DiscoveredFile,
  type MonthSlice,
} from './fs-utils.js';
import { claudeConfigs, readClaudeCodeLogin, type NativeLogin } from './native-limits.js';

const LOOKBACK_DAYS_WITH_BUFFER = 32;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface LocalCollectorOptions extends TimezoneOptions {
  homeDir: string;
  nowMs?: number;
  /** Where `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `XDG_DATA_HOME` come from (default: none). */
  env?: Record<string, string | undefined>;
  /** Ask Claude and ChatGPT for live limits with this machine's own CLI login (default false). */
  liveLimits?: boolean;
  fetchImpl?: typeof fetch;
  readKeychain?: (service: string) => Promise<string | null>;
  /**
   * Logins already read. collectAllLocal reads them before any log scan: a big scan fills libuv's
   * thread pool, DNS waits behind it, and the 5-second request times out.
   */
  logins?: { claude?: NativeLogin; codex?: NativeLogin };
}

interface DeduplicatedEntry {
  timestampMs: number;
  model?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

/** `$CLAUDE_CONFIG_DIR/projects` and `~/.claude/projects`, once each (Orca symlinks one to the other). */
async function claudeProjectDirs(options: LocalCollectorOptions): Promise<string[]> {
  const dirs = new Map<string, string>();
  for (const { dir } of claudeConfigs(options.homeDir, options.env ?? {})) {
    const projects = path.join(dir, 'projects');
    if (!(await pathExists(projects))) continue;
    const real = await fs.promises.realpath(projects).catch(() => projects);
    if (!dirs.has(real)) dirs.set(real, projects);
  }
  return [...dirs.values()];
}

/** The fields of an assistant line the token count reads, so a live sync keeps only those. */
function usageLine(obj: Record<string, unknown>): Record<string, unknown> | undefined {
  const message = obj.message as Record<string, unknown> | undefined;
  const usage = message?.usage as Record<string, unknown> | undefined;
  if (!usage || typeof usage !== 'object') return undefined;
  return {
    timestamp: obj.timestamp,
    requestId: obj.requestId,
    message: {
      id: message!.id,
      model: message!.model,
      usage: {
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        cache_read_input_tokens: usage.cache_read_input_tokens,
        cache_creation_input_tokens: usage.cache_creation_input_tokens,
      },
    },
  };
}

/** Claude Code's session logs written since `minMtimeMs`; null without a projects folder. */
export async function claudeLogFiles(options: LocalCollectorOptions, minMtimeMs: number): Promise<DiscoveredFile[] | null> {
  const dirs = await claudeProjectDirs(options);
  if (dirs.length === 0) return null;
  return (await Promise.all(dirs.map((dir) => walkFiles(dir, (name) => name.endsWith('.jsonl'), { maxDepth: 5, minMtimeMs })))).flat();
}

/** Token records of the logs written in the last 32 days. */
export async function readClaudeTokenRecords(
  options: LocalCollectorOptions,
  nowMs: number,
): Promise<{ records: TokenUsageRecord[]; filesScanned: number; latestTimestampMs: number; reason?: string }> {
  const recentFiles = await claudeLogFiles(options, nowMs - LOOKBACK_DAYS_WITH_BUFFER * DAY_MS);
  if (!recentFiles) return { records: [], filesScanned: 0, latestTimestampMs: 0, reason: 'claude_code_projects_dir_not_found' };
  if (recentFiles.length === 0) {
    return { records: [], filesScanned: 0, latestTimestampMs: 0, reason: 'claude_code_no_recent_session_logs' };
  }
  const { records, latestTimestampMs } = await readClaudeFiles(recentFiles);
  return {
    records,
    filesScanned: recentFiles.length,
    latestTimestampMs,
    ...(records.length === 0 ? { reason: 'claude_code_no_token_usage_records' } : {}),
  };
}

/**
 * The token records of these logs, each message once; with `slice`, only that month's (the history
 * backfill). A message counts at the time of the chunk that wins (the most output, then the latest):
 * a log's own chunks are weighed all together, whatever month they fall in, and copies in other logs
 * an hour either side of the month too, so it counts in exactly one month. A session Claude Code
 * continues in a new log starts that log with its earlier records copied as they were, times and all,
 * so those copies fall in the month of the originals and count once with them.
 * shortcut: a copy of a message in another log at a time more than an hour from the original's, across a month's edge, counts in both months (Claude Code writes none such); read the logs' message ids for all 13 months first if one ever shows up.
 */
export async function readClaudeFiles(recentFiles: DiscoveredFile[], slice?: MonthSlice): Promise<{ records: TokenUsageRecord[]; latestTimestampMs: number }> {
  const deduped = new Map<string, DeduplicatedEntry>();
  let latestTimestampMs = 0;
  const near = slice && { fromMs: slice.fromMs - 3_600_000, toMs: slice.toMs + 3_600_000 };
  const better = (entry: DeduplicatedEntry, prev: DeduplicatedEntry | undefined) =>
    !prev || entry.outputTokens > prev.outputTokens || (entry.outputTokens === prev.outputTokens && entry.timestampMs >= prev.timestampMs);

  for (let fileIdx = 0; fileIdx < recentFiles.length; fileIdx += 1) {
    const file = recentFiles[fileIdx]!;
    // A month's read weighs a log's own chunks first (below); a sync, every log's at once.
    const inFile = slice ? new Map<string, DeduplicatedEntry>() : deduped;
    // Only assistant lines carry `"usage"`; the rest (prompts, tool output) are most of the bytes.
    await forEachJsonLine(file.fullPath, (obj, lineKey) => {
      const message = obj.message as Record<string, unknown> | undefined;
      if (!message || typeof message !== 'object') return;
      const usage = message.usage as Record<string, unknown> | undefined;
      if (!usage || typeof usage !== 'object') return;

      const timestampMs = parseTimestampMs(obj.timestamp) ?? Math.round(file.mtimeMs);
      inSlice(slice, file.fullPath, timestampMs); // notes the log's first record
      if (timestampMs > latestTimestampMs) latestTimestampMs = timestampMs;

      const inputTokens = asFiniteNonNegativeInt(usage.input_tokens);
      const outputTokens = asFiniteNonNegativeInt(usage.output_tokens);
      const cacheReadTokens = asFiniteNonNegativeInt(usage.cache_read_input_tokens);
      const cacheCreationTokens = asFiniteNonNegativeInt(usage.cache_creation_input_tokens);

      if (inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens === 0) {
        return;
      }

      const messageId = typeof message.id === 'string' && message.id.length > 0 ? message.id : null;
      const requestId =
        typeof obj.requestId === 'string' && obj.requestId.length > 0 ? obj.requestId : null;
      const dedupeKey = messageId ?? requestId ?? `${fileIdx}:${lineKey}`;
      const model =
        typeof message.model === 'string' && message.model.length <= 64 ? message.model : undefined;

      const entry = { timestampMs, model, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens };
      if (better(entry, inFile.get(dedupeKey))) inFile.set(dedupeKey, entry);
    }, { needle: '"usage"', keep: usageLine });

    if (near) {
      for (const [key, entry] of inFile) {
        if (entry.timestampMs < near.fromMs || entry.timestampMs >= near.toMs) continue;
        if (better(entry, deduped.get(key))) deduped.set(key, entry);
      }
    }
  }

  const records = [...deduped.values()];
  return { records: slice ? records.filter((r) => r.timestampMs >= slice.fromMs && r.timestampMs < slice.toMs) : records, latestTimestampMs };
}

/**
 * Read-only local collector for Claude Code: token counts from `projects/**\/*.jsonl` (under
 * `CLAUDE_CONFIG_DIR` and `~/.claude`) and, with `liveLimits`, the 5h/7d limits of the CLI's own
 * login (see native-limits.ts).
 *
 * Privacy guarantee:
 * - Reads ONLY numeric token counters, timestamps, and model identifiers from the logs.
 * - The OAuth token stays in memory and goes only to api.anthropic.com; the organisation id leaves
 *   only as a hash (the card key the browser extension and Orca use for the same account).
 * - Deduplicates streaming assistant chunks sharing `message.id` or `requestId`.
 */
export async function collectClaudeCodeLocal(
  options: LocalCollectorOptions,
): Promise<CollectorResult> {
  const nowMs = options.nowMs ?? Date.now();
  const login: NativeLogin =
    options.logins?.claude ??
    (options.liveLimits
      ? await readClaudeCodeLogin({ homeDir: options.homeDir, nowMs, env: options.env ?? {}, fetchImpl: options.fetchImpl, readKeychain: options.readKeychain })
      : {});
  const logs = await readClaudeTokenRecords(options, nowMs);
  const { records } = logs;
  const windows = login.limits?.windows ?? [];

  if (records.length === 0 && windows.length === 0) {
    // A failed read still belongs in x-limit-reads without a token snapshot. No login and no
    // logs may just mean Claude was never installed. Keep that local, along with unknown reasons.
    const failure = options.liveLimits && login.reason && /^(login_expired|network|http_\d{3}|no_windows_in_response)$/.test(login.reason);
    return CollectorResultSchema.parse({
      providerId: 'claude_code',
      sourceType: 'cli',
      status: 'unavailable',
      reason: failure ? `limits_${login.reason}` : logs.reason,
      diagnostics: {
        filesScanned: logs.filesScanned,
        recordsParsed: 0,
        metricsAvailable: [],
        metricsMissing: ['tokens', 'subscription_percent', 'resets_at'],
      },
    });
  }

  const tokenOptions = { nowMs, costBasis: 'api_equivalent' as const };
  const tokens =
    records.length > 0
      ? aggregateTokenRecords(records, {
          ...tokenOptions,
          timezone: options.timezone,
          tzOffsetMinutes: options.tzOffsetMinutes,
          todayStartMs: options.todayStartMs,
        })
      : undefined;
  const hourlyBuckets = records.length > 0 ? aggregateHourlyTokenBuckets(records, tokenOptions) : [];
  const modelDays = aggregateModelDays(records, { nowMs });
  const updatedAt = Math.max(logs.latestTimestampMs, login.limits?.fetchedAt ?? 0) || Math.round(nowMs);

  return CollectorResultSchema.parse({
    providerId: 'claude_code',
    sourceType: 'cli',
    status: 'ok',
    ...(options.liveLimits && login.reason ? { reason: `limits_${login.reason}` } : {}),
    snapshot: {
      providerId: 'claude_code',
      providerGroup: 'claude',
      ...(login.accountKey ? { accountKey: login.accountKey } : {}),
      displayName: 'Claude Code',
      sourceType: 'cli',
      ...(login.limits?.planLabel ? { planLabel: login.limits.planLabel } : {}),
      windows,
      ...(tokens ? { tokens } : {}),
      ...(hourlyBuckets.length > 0 ? { hourlyBuckets } : {}),
      ...(modelDays.length > 0 ? { modelDays } : {}),
      updatedAt,
    },
    diagnostics: {
      filesScanned: logs.filesScanned,
      recordsParsed: records.length,
      metricsAvailable: [
        ...(windows.length > 0 ? ['subscription_percent', 'resets_at'] : []),
        ...(records.length > 0 ? ['tokens_today', 'tokens_7d', 'tokens_30d', 'hourly_buckets', 'api_equivalent_cost_usd'] : []),
      ],
      metricsMissing: [
        ...(windows.length > 0 ? [] : ['subscription_percent', 'resets_at']),
        ...(records.length > 0 ? [] : ['tokens']),
      ],
    },
  });
}
