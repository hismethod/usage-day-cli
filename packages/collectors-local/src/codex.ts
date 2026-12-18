import path from 'node:path';
import {
  CollectorResultSchema,
  aggregateHourlyTokenBuckets,
  aggregateModelDays,
  aggregateTokenRecords,
  type BalanceInfo,
  type CollectorResult,
  type TokenUsageRecord,
  type UsageWindow,
} from '@ai-usage-widget/core';
import type { LocalCollectorOptions } from './claude-code.js';
import {
  asFiniteNonNegativeInt,
  forEachJsonLine,
  inSlice,
  parseTimestampMs,
  pathExists,
  readsZstd,
  walkFiles,
  type DiscoveredFile,
  type MonthSlice,
} from './fs-utils.js';
import { codexHome, readCodexLogin, type NativeLogin } from './native-limits.js';

const LOOKBACK_DAYS_WITH_BUFFER = 32;
const DAY_MS = 24 * 60 * 60 * 1000;

const SAFE_PLAN_LABELS: Record<string, string> = {
  free: 'Free',
  plus: 'Plus',
  pro: 'Pro',
  prolite: 'Pro',
  team: 'Team',
  enterprise: 'Enterprise',
  edu: 'Edu',
  go: 'Go',
  max: 'Max',
};

function mapRateLimitWindow(
  raw: unknown,
  fallbackKey: string,
  fallbackLabel: string,
): UsageWindow | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.used_percent !== 'number' || !Number.isFinite(obj.used_percent)) {
    return null;
  }

  const windowMinutes =
    typeof obj.window_minutes === 'number' && Number.isFinite(obj.window_minutes)
      ? Math.round(obj.window_minutes)
      : null;

  let key = fallbackKey;
  let label = fallbackLabel;
  if (windowMinutes === 300) {
    key = 'session_5h';
    label = '5h';
  } else if (windowMinutes === 10080) {
    key = 'weekly_7d';
    label = '7d';
  } else if (windowMinutes === 43200) {
    key = 'monthly_30d';
    label = '30d';
  } else if (windowMinutes && windowMinutes > 0) {
    key = `window_${windowMinutes}m`;
    label = windowMinutes >= 60 ? `${Math.round(windowMinutes / 60)}h` : `${windowMinutes}m`;
  }

  const resetsAt = parseTimestampMs(obj.resets_at);
  return {
    key,
    label,
    usedPercent: Math.min(100, Math.max(0, Number(obj.used_percent.toFixed(2)))),
    resetsAt,
  };
}

function normalizeCodexTokenUsage(
  usageObj: Record<string, unknown>,
  timestampMs: number,
  model?: string,
): TokenUsageRecord | null {
  const rawInput = asFiniteNonNegativeInt(usageObj.input_tokens);
  const cachedInput = asFiniteNonNegativeInt(usageObj.cached_input_tokens);
  const cacheWriteInput = asFiniteNonNegativeInt(usageObj.cache_write_input_tokens);
  const outputTokens = asFiniteNonNegativeInt(usageObj.output_tokens);

  if (rawInput + outputTokens + cachedInput + cacheWriteInput === 0) {
    return null;
  }

  // In Codex logs, `cached_input_tokens` is a subset of `input_tokens`
  // (input_tokens + output_tokens === total_tokens). Split them to avoid double counting.
  const nonCachedInput = Math.max(0, rawInput - cachedInput - cacheWriteInput);
  return {
    timestampMs,
    model,
    inputTokens: nonCachedInput,
    outputTokens,
    cacheReadTokens: cachedInput,
    cacheCreationTokens: cacheWriteInput,
  };
}

/**
 * Read-only local collector for Codex CLI (`$CODEX_HOME/sessions/**\/*.jsonl` and `.jsonl.zst`, and
 * `archived_sessions`; default `~/.codex`).
 *
 * Extracts:
 * - Token usage (`token_usage_record` deduplicated by `response_id`, or fallback `event_msg:token_count`).
 * - Subscription rate-limit windows (`primary` 5h & `secondary` 7d) + generic `plan_type` from `event_msg:token_count`.
 *
 * - With `liveLimits`, fresher 5h/7d limits from chatgpt.com with the CLI's own login
 *   (see native-limits.ts); the session logs' newest `rate_limits` stay the fallback.
 *
 * Privacy guarantee:
 * - `auth.json` is read only for that live request: the token goes to chatgpt.com and nowhere else.
 * - Never reads prompt text, tool outputs, or `cwd`.
 */
export async function collectCodexLocal(options: LocalCollectorOptions): Promise<CollectorResult> {
  const nowMs = options.nowMs ?? Date.now();
  const native: NativeLogin =
    options.logins?.codex ??
    (options.liveLimits ? await readCodexLogin({ homeDir: options.homeDir, nowMs, env: options.env ?? {}, fetchImpl: options.fetchImpl }) : {});
  const collected = await collectCodexLogs(options, nowMs);
  // Tokens and limits of the signed-in account share its card, with or without live limits.
  const identity = native.accountKey
    ? { accountKey: native.accountKey, ...(native.accountAliases ? { accountAliases: native.accountAliases } : {}) }
    : {};
  const logs = native.accountKey && collected.snapshot ? { ...collected, snapshot: { ...collected.snapshot, ...identity } } : collected;
  const live = native.limits;
  if (!live) return native.reason && logs.snapshot ? { ...logs, reason: `limits_${native.reason}` } : logs;

  const fromLogs = logs.snapshot;
  return CollectorResultSchema.parse({
    providerId: 'codex',
    sourceType: 'cli',
    status: 'ok',
    snapshot: {
      providerId: 'codex',
      providerGroup: 'chatgpt',
      ...identity,
      displayName: 'Codex CLI',
      sourceType: 'cli',
      ...((live.planLabel ?? fromLogs?.planLabel) ? { planLabel: live.planLabel ?? fromLogs?.planLabel } : {}),
      windows: live.windows,
      ...(fromLogs?.tokens ? { tokens: fromLogs.tokens } : {}),
      ...(fromLogs?.hourlyBuckets ? { hourlyBuckets: fromLogs.hourlyBuckets } : {}),
      ...(fromLogs?.modelDays ? { modelDays: fromLogs.modelDays } : {}),
      ...((live.balance ?? fromLogs?.balance) ? { balance: live.balance ?? fromLogs?.balance } : {}),
      updatedAt: Math.max(fromLogs?.updatedAt ?? 0, live.fetchedAt),
    },
    diagnostics: {
      ...logs.diagnostics,
      metricsAvailable: [...new Set(['subscription_percent', 'resets_at', ...(logs.diagnostics?.metricsAvailable ?? [])])],
      metricsMissing: (logs.diagnostics?.metricsMissing ?? []).filter((m) => m !== 'subscription_percent' && m !== 'resets_at'),
    },
  });
}

/** A session's rollout: `.jsonl`, or `.jsonl.zst` once Codex compressed it (most sessions older than about a week). */
const isRollout = (name: string) => name.endsWith('.jsonl') || (readsZstd && name.endsWith('.jsonl.zst'));

/**
 * One file per session. To write to a compressed session again Codex puts its `.jsonl` back before it
 * deletes the `.zst`, so both can be there for a moment; archiving moves both to archived_sessions under
 * the same name. Like Codex, the plain file is read first.
 */
function onePerSession<F extends Pick<DiscoveredFile, 'fullPath' | 'mtimeMs'>>(files: F[]): F[] {
  const plain = (f: F) => !f.fullPath.endsWith('.zst');
  const bySession = new Map<string, F>();
  for (const f of files) {
    const id = path.basename(f.fullPath).replace(/\.zst$/, '');
    const prev = bySession.get(id);
    if (!prev || (plain(f) && !plain(prev)) || (plain(f) === plain(prev) && f.mtimeMs > prev.mtimeMs)) bySession.set(id, f);
  }
  return [...bySession.values()];
}

/** The three kinds of line read below, with only the fields read (a live sync keeps just these). */
function codexLine(obj: Record<string, unknown>): Record<string, unknown> | undefined {
  const { type, timestamp } = obj;
  const payload = obj.payload as Record<string, unknown> | undefined;
  if (!payload || typeof payload !== 'object') return undefined;
  if (type === 'turn_context') return { type, timestamp, payload: { model: payload.model } };
  if (type === 'token_usage_record') return { type, timestamp, payload: { usage: payload.usage, response_id: payload.response_id } };
  if (type === 'event_msg' && payload.type === 'token_count') {
    return { type, timestamp, payload: { type: payload.type, info: payload.info, rate_limits: payload.rate_limits } };
  }
  return undefined;
}

/** `sessions` and `archived_sessions` under CODEX_HOME, those that exist. */
async function codexSessionDirs(options: LocalCollectorOptions): Promise<string[]> {
  const root = codexHome(options.homeDir, options.env ?? {});
  const dirs: string[] = [];
  for (const dir of [path.join(root, 'sessions'), path.join(root, 'archived_sessions')]) {
    if (await pathExists(dir)) dirs.push(dir);
  }
  return dirs;
}

/** Session files written since `minMtimeMs`, one per session, newest first. */
async function codexSessionFiles(dirs: string[], minMtimeMs: number): Promise<DiscoveredFile[]> {
  const found: DiscoveredFile[] = [];
  for (const dir of dirs) found.push(...(await walkFiles(dir, isRollout, { maxDepth: 6, minMtimeMs })));
  return onePerSession(found).sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** Token records, and the newest limits, plan and credits, of these session files; with `slice`, one month's records (the history backfill). */
export async function readCodexFiles(files: DiscoveredFile[], slice?: MonthSlice): Promise<{
  records: TokenUsageRecord[];
  latestWindows: UsageWindow[];
  latestPlanLabel?: string;
  latestBalance?: BalanceInfo;
  latestActivityTs: number;
}> {
  const allTokenRecords: TokenUsageRecord[] = [];
  let latestRateLimitTs = 0;
  let latestWindows: UsageWindow[] = [];
  let latestPlanLabel: string | undefined;
  let latestBalance: BalanceInfo | undefined;
  let latestActivityTs = 0;

  for (const file of files) {
    let currentModel: string | undefined;
    const responseRecords = new Map<string, TokenUsageRecord>();
    const fallbackRecords: TokenUsageRecord[] = [];
    let lastCumulativeTotal = -1;
    // A file with per-response records counts those only, in every month (the totals below are their sum).
    let byResponse = false;

    await forEachJsonLine(file.fullPath, (obj, lineKey) => {
      const ts = parseTimestampMs(obj.timestamp) ?? Math.round(file.mtimeMs);

      if (obj.type === 'turn_context') {
        const payload = obj.payload as Record<string, unknown> | undefined;
        if (payload && typeof payload.model === 'string' && payload.model.length <= 64) {
          currentModel = payload.model;
        }
        return;
      }

      if (obj.type === 'token_usage_record') {
        const payload = obj.payload as Record<string, unknown> | undefined;
        const usage = payload?.usage as Record<string, unknown> | undefined;
        if (!usage) return;
        const rec = normalizeCodexTokenUsage(usage, ts, currentModel);
        if (!rec) return;
        byResponse = true;
        inSlice(slice, file.fullPath, ts); // notes the log's first record; the month is picked once the whole log is read

        const responseId =
          typeof payload?.response_id === 'string' && payload.response_id.length > 0
            ? payload.response_id
            : `line:${lineKey}`;
        responseRecords.set(responseId, rec);
        if (ts > latestActivityTs) latestActivityTs = ts;
        return;
      }

      if (obj.type === 'event_msg') {
        const payload = obj.payload as Record<string, unknown> | undefined;
        if (!payload || payload.type !== 'token_count') return;

        const info = payload.info as Record<string, unknown> | undefined;
        if (info && typeof info === 'object') {
          const totalUsage = info.total_token_usage as Record<string, unknown> | undefined;
          const lastUsage = info.last_token_usage as Record<string, unknown> | undefined;
          const cumulativeTotal = asFiniteNonNegativeInt(totalUsage?.total_tokens);
          if (lastUsage && cumulativeTotal > lastCumulativeTotal) {
            const rec = normalizeCodexTokenUsage(lastUsage, ts, currentModel);
            if (rec) {
              // The running total counts every turn of the file, whichever month is being read.
              if (inSlice(slice, file.fullPath, ts)) fallbackRecords.push(rec);
              lastCumulativeTotal = cumulativeTotal;
              if (ts > latestActivityTs) latestActivityTs = ts;
            }
          }
        }

        const rateLimits = payload.rate_limits as Record<string, unknown> | undefined;
        if (rateLimits && typeof rateLimits === 'object' && ts >= latestRateLimitTs) {
          const parsedWindows: UsageWindow[] = [];
          const primary = mapRateLimitWindow(rateLimits.primary, 'session_5h', '5h');
          const secondary = mapRateLimitWindow(rateLimits.secondary, 'weekly_7d', '7d');
          if (primary) parsedWindows.push(primary);
          if (secondary) parsedWindows.push(secondary);

          if (parsedWindows.length > 0) {
            latestRateLimitTs = ts;
            latestWindows = parsedWindows;
            if (ts > latestActivityTs) latestActivityTs = ts;

            if (typeof rateLimits.plan_type === 'string') {
              const safePlan = SAFE_PLAN_LABELS[rateLimits.plan_type.toLowerCase()];
              if (safePlan) latestPlanLabel = safePlan;
            }

            const credits = rateLimits.credits as Record<string, unknown> | undefined;
            if (
              credits &&
              typeof credits.balance === 'number' &&
              Number.isFinite(credits.balance)
            ) {
              latestBalance = {
                unit: 'credits',
                remaining: Number(credits.balance.toFixed(4)),
              };
            }
          }
        }
      }
    }, { keep: codexLine });

    if (byResponse) {
      // A response counts once, in the month of its last record, whichever month is being read.
      for (const rec of responseRecords.values()) if (!slice || (rec.timestampMs >= slice.fromMs && rec.timestampMs < slice.toMs)) allTokenRecords.push(rec);
    } else {
      allTokenRecords.push(...fallbackRecords);
    }
  }

  return { records: allTokenRecords, latestWindows, latestPlanLabel, latestBalance, latestActivityTs };
}

/** Codex session files written since `sinceMs`, one per session (the history backfill, history.ts). */
export const codexLogFiles = async (options: LocalCollectorOptions, sinceMs: number): Promise<DiscoveredFile[]> =>
  codexSessionFiles(await codexSessionDirs(options), sinceMs);

async function collectCodexLogs(options: LocalCollectorOptions, nowMs: number): Promise<CollectorResult> {
  const existingDirs = await codexSessionDirs(options);
  if (existingDirs.length === 0) {
    return CollectorResultSchema.parse({
      providerId: 'codex',
      sourceType: 'cli',
      status: 'unavailable',
      reason: 'codex_sessions_dir_not_found',
      diagnostics: {
        filesScanned: 0,
        recordsParsed: 0,
        metricsAvailable: [],
        metricsMissing: ['tokens', 'subscription_percent', 'resets_at'],
      },
    });
  }

  let files = await codexSessionFiles(existingDirs, nowMs - LOOKBACK_DAYS_WITH_BUFFER * DAY_MS);
  // If no files were modified in the last 32 days, inspect the newest single file for stale rate-limit info.
  if (files.length === 0) {
    const newest: DiscoveredFile[] = [];
    for (const dir of existingDirs) {
      const all = await walkFiles(dir, isRollout, { maxDepth: 6 });
      if (all[0]) newest.push(all[0]);
    }
    files = onePerSession(newest).sort((a, b) => b.mtimeMs - a.mtimeMs);
  }
  if (files.length === 0) {
    return CollectorResultSchema.parse({
      providerId: 'codex',
      sourceType: 'cli',
      status: 'unavailable',
      reason: 'codex_no_session_logs_found',
      diagnostics: {
        filesScanned: 0,
        recordsParsed: 0,
        metricsAvailable: [],
        metricsMissing: ['tokens', 'subscription_percent', 'resets_at'],
      },
    });
  }

  const { records: allTokenRecords, latestWindows, latestPlanLabel, latestBalance, latestActivityTs } = await readCodexFiles(files);

  if (allTokenRecords.length === 0 && latestWindows.length === 0) {
    return CollectorResultSchema.parse({
      providerId: 'codex',
      sourceType: 'cli',
      status: 'unavailable',
      reason: 'codex_no_usage_or_rate_limit_events',
      diagnostics: {
        filesScanned: files.length,
        recordsParsed: 0,
        metricsAvailable: [],
        metricsMissing: ['tokens', 'subscription_percent', 'resets_at'],
      },
    });
  }

  const tokens = aggregateTokenRecords(allTokenRecords, {
    nowMs,
    costBasis: 'api_equivalent',
    timezone: options.timezone,
    tzOffsetMinutes: options.tzOffsetMinutes,
    todayStartMs: options.todayStartMs,
  });
  const hourlyBuckets = aggregateHourlyTokenBuckets(allTokenRecords, {
    nowMs,
    costBasis: 'api_equivalent',
  });
  const modelDays = aggregateModelDays(allTokenRecords, { nowMs });
  const updatedAt = latestActivityTs > 0 ? latestActivityTs : Math.round(files[0]!.mtimeMs);

  const metricsAvailable: string[] = [];
  const metricsMissing: string[] = [];
  if (latestWindows.length > 0) {
    metricsAvailable.push('subscription_percent', 'resets_at');
  } else {
    metricsMissing.push('subscription_percent', 'resets_at');
  }
  if (allTokenRecords.length > 0) {
    metricsAvailable.push(
      'tokens_today',
      'tokens_7d',
      'tokens_30d',
      'hourly_buckets',
      'api_equivalent_cost_usd',
    );
  } else {
    metricsMissing.push('tokens');
  }

  return CollectorResultSchema.parse({
    providerId: 'codex',
    sourceType: 'cli',
    status: 'ok',
    snapshot: {
      providerId: 'codex',
      providerGroup: 'chatgpt',
      displayName: 'Codex CLI',
      sourceType: 'cli',
      ...(latestPlanLabel ? { planLabel: latestPlanLabel } : {}),
      windows: latestWindows,
      tokens,
      ...(hourlyBuckets.length > 0 ? { hourlyBuckets } : {}),
      ...(modelDays.length > 0 ? { modelDays } : {}),
      ...(latestBalance ? { balance: latestBalance } : {}),
      updatedAt,
    },
    diagnostics: {
      filesScanned: files.length,
      recordsParsed: allTokenRecords.length,
      metricsAvailable,
      metricsMissing,
    },
  });
}
