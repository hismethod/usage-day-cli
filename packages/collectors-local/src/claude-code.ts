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
  parseTimestampMs,
  pathExists,
  walkFiles,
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

async function readClaudeTokenRecords(
  options: LocalCollectorOptions,
  nowMs: number,
): Promise<{ records: TokenUsageRecord[]; filesScanned: number; latestTimestampMs: number; reason?: string }> {
  const dirs = await claudeProjectDirs(options);
  if (dirs.length === 0) return { records: [], filesScanned: 0, latestTimestampMs: 0, reason: 'claude_code_projects_dir_not_found' };

  const minMtimeMs = nowMs - LOOKBACK_DAYS_WITH_BUFFER * DAY_MS;
  const recentFiles = (
    await Promise.all(dirs.map((dir) => walkFiles(dir, (name) => name.endsWith('.jsonl'), { maxDepth: 5, minMtimeMs })))
  ).flat();
  if (recentFiles.length === 0) {
    return { records: [], filesScanned: 0, latestTimestampMs: 0, reason: 'claude_code_no_recent_session_logs' };
  }

  const deduped = new Map<string, DeduplicatedEntry>();
  let latestTimestampMs = 0;

  for (let fileIdx = 0; fileIdx < recentFiles.length; fileIdx += 1) {
    const file = recentFiles[fileIdx]!;
    // Only assistant lines carry `"usage"`; the rest (prompts, tool output) are most of the bytes.
    await forEachJsonLine(file.fullPath, (obj, lineKey) => {
      const message = obj.message as Record<string, unknown> | undefined;
      if (!message || typeof message !== 'object') return;
      const usage = message.usage as Record<string, unknown> | undefined;
      if (!usage || typeof usage !== 'object') return;

      const timestampMs = parseTimestampMs(obj.timestamp) ?? Math.round(file.mtimeMs);
      if (timestampMs > latestTimestampMs) {
        latestTimestampMs = timestampMs;
      }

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

      const prev = deduped.get(dedupeKey);
      if (
        !prev ||
        outputTokens > prev.outputTokens ||
        (outputTokens === prev.outputTokens && timestampMs >= prev.timestampMs)
      ) {
        deduped.set(dedupeKey, {
          timestampMs,
          model,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheCreationTokens,
        });
      }
    }, { needle: '"usage"', keep: usageLine });
  }

  const records: TokenUsageRecord[] = [...deduped.values()];
  return {
    records,
    filesScanned: recentFiles.length,
    latestTimestampMs,
    ...(records.length === 0 ? { reason: 'claude_code_no_token_usage_records' } : {}),
  };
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
    return CollectorResultSchema.parse({
      providerId: 'claude_code',
      sourceType: 'cli',
      status: 'unavailable',
      reason: logs.reason,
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
