import {
  ALL_ACCOUNTS_KEY,
  DEFAULT_ACCOUNT_KEY,
  PROVIDER_GROUP_LABELS,
  TOKEN_PERIODS,
  resolveProviderGroup,
  type BalanceInfo,
  type CostBasis,
  type DailyHistoryPoint,
  type EvaluatedUsageWindow,
  type HourlyTokenBucket,
  type ModelDayTokens,
  type PeriodCostBreakdown,
  type PrimaryWindowView,
  type ProviderSnapshot,
  type ProviderSourceDetail,
  type SourceType,
  type TokenUsagePeriod,
  type TokenUsageSummary,
  type UsageWindow,
  type WidgetProviderView,
  type WidgetSummaryResponse,
  type WindowStatus,
} from './schemas.js';
import { compareLimits, ID_LIKE, modelLimitName } from './model-limits.js';
import { pickDiary } from './diary.js';
import { runoutAt, type RunoutWindow } from './limit-forecast.js';
import { isSensitiveDataFree } from './privacy.js';
import { MAX_MODELS_PER_DAY, MODEL_NAME, OTHER_MODELS, UNKNOWN_MODEL } from './vocabulary.js';

export const DEFAULT_STALE_THRESHOLD_MS = 60 * 60 * 1000; // 1 hour per MVP spec

const HOUR_MS = 60 * 60 * 1000;
/** A record up to a minute ahead of the clock is sent (clock skew); a later one waits for its time (every sync, and the history backfill's Antigravity steps). */
export const FUTURE_SKEW_MS = 60_000;
const DAY_MS = 24 * HOUR_MS;
/** How long a source's `Team Standard`/`Team Premium` outweighs a newer bare `Team` on the card (#258). */
const TEAM_KIND_FRESH_MS = 7 * DAY_MS;

export interface TokenUsageRecord {
  timestampMs: number;
  model?: string;
  /** `model` is a stand-in for pricing only (the log named none): counted as UNKNOWN_MODEL per model. */
  modelGuessed?: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  /** Optional pre-calculated cost in USD; when omitted, estimated from model pricing table. */
  costUsd?: number | null;
}

interface ModelPricingPerMillion {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * Best-effort public API list-price table (USD per 1M tokens) for local estimation.
 * Local CLI subscription logs do not include billed dollar amounts, so estimatedCostUsd
 * reflects API-equivalent value (`costBasis: 'api_equivalent'`).
 */
const MODEL_PRICING_RULES: Array<{ match: RegExp; pricing: ModelPricingPerMillion }> = [
  // Anthropic Claude family
  {
    match: /claude[-_]?opus/i,
    pricing: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  },
  {
    match: /claude[-_]?sonnet/i,
    pricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  },
  {
    match: /claude[-_]?haiku/i,
    pricing: { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1.0 },
  },
  {
    match: /claude/i,
    pricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  },
  // OpenAI / Codex family
  {
    match: /(?:gpt-4o-mini|o4-mini|o3-mini|gpt-5-mini|codex-mini)/i,
    pricing: { input: 0.6, output: 2.4, cacheRead: 0.15, cacheWrite: 0.6 },
  },
  {
    match: /(?:gpt-5|gpt-6|o3|codex)/i,
    pricing: { input: 2.5, output: 10, cacheRead: 0.625, cacheWrite: 2.5 },
  },
  {
    match: /gpt-4/i,
    pricing: { input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 2.5 },
  },
  // Google Gemini family
  {
    match: /gemini.*flash/i,
    pricing: { input: 0.15, output: 0.6, cacheRead: 0.0375, cacheWrite: 0.15 },
  },
  {
    match: /gemini/i,
    pricing: { input: 1.25, output: 10, cacheRead: 0.3125, cacheWrite: 1.25 },
  },
  // xAI Grok family
  {
    match: /grok.*(?:mini|fast)/i,
    pricing: { input: 0.2, output: 0.5, cacheRead: 0.05, cacheWrite: 0.2 },
  },
  {
    match: /grok/i,
    pricing: { input: 3, output: 15, cacheRead: 0.75, cacheWrite: 3 },
  },
];

export function estimateRecordCostUsd(record: TokenUsageRecord): number | null {
  if (typeof record.costUsd === 'number' && Number.isFinite(record.costUsd)) {
    return Math.max(0, record.costUsd);
  }
  if (!record.model) {
    return null;
  }

  const rule = MODEL_PRICING_RULES.find((entry) => entry.match.test(record.model ?? ''));
  if (!rule) {
    return null;
  }

  const input = Math.max(0, record.inputTokens);
  const output = Math.max(0, record.outputTokens);
  const cacheRead = Math.max(0, record.cacheReadTokens ?? 0);
  const cacheWrite = Math.max(0, record.cacheCreationTokens ?? 0);

  const usd =
    (input * rule.pricing.input +
      output * rule.pricing.output +
      cacheRead * rule.pricing.cacheRead +
      cacheWrite * rule.pricing.cacheWrite) /
    1_000_000;

  return usd;
}

export interface TimezoneOptions {
  /** IANA timezone name (e.g. 'Asia/Seoul', 'America/Los_Angeles', 'UTC'). */
  timezone?: string;
  /**
   * Minutes east of UTC (ISO-8601 convention: KST UTC+9 = +540, PST UTC-8 = -480).
   * Note: this is the negation of JS `Date.prototype.getTimezoneOffset()`.
   */
  tzOffsetMinutes?: number;
  /** Explicit local midnight epoch ms; takes highest precedence when supplied. */
  todayStartMs?: number;
}

export function getSystemTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && /^[A-Za-z0-9_/+.-]+$/.test(tz)) {
      return tz;
    }
  } catch {
    // Fallback to UTC
  }
  return 'UTC';
}

export function getSystemTzOffsetMinutes(nowMs = Date.now()): number {
  const offset = -new Date(nowMs).getTimezoneOffset();
  return Object.is(offset, -0) ? 0 : offset;
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    zonedFormat(timeZone);
    return true;
  } catch {
    return false;
  }
}

// Building an Intl.DateTimeFormat costs far more than formatting with one, and day bucketing calls
// this per record (#340: admin sort by tokens spent most of its CPU here), so keep one per zone.
const zonedFormats = new Map<string, Intl.DateTimeFormat>();

function zonedFormat(timeZone: string): Intl.DateTimeFormat {
  let fmt = zonedFormats.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    // Zone names can come from requests; a cap keeps odd spellings from growing the map forever.
    if (zonedFormats.size >= 500) zonedFormats.clear();
    zonedFormats.set(timeZone, fmt);
  }
  return fmt;
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function getZonedDateParts(epochMs: number, timeZone: string): ZonedParts {
  // UTC needs no zone rules: the Date's own UTC fields are the same answer without Intl (the board and
  // the admin list count tokens by UTC day over every hour).
  if (timeZone === 'UTC') {
    const d = new Date(epochMs);
    return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: d.getUTCSeconds() };
  }
  const parts = zonedFormat(timeZone).formatToParts(new Date(epochMs));
  const map: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = Number.parseInt(part.value, 10);
    }
  }
  return {
    year: map.year ?? 1970,
    month: map.month ?? 1,
    day: map.day ?? 1,
    hour: map.hour === 24 ? 0 : (map.hour ?? 0),
    minute: map.minute ?? 0,
    second: map.second ?? 0,
  };
}

export function getTimezoneOffsetMinutesAt(epochMs: number, timeZone: string): number {
  const p = getZonedDateParts(epochMs, timeZone);
  const asUtcMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const flooredEpoch = Math.floor(epochMs / 1000) * 1000;
  const mins = Math.round((asUtcMs - flooredEpoch) / 60_000);
  return Object.is(mins, -0) ? 0 : mins;
}

export function getUtcDayStartMs(nowMs: number): number {
  const date = new Date(nowMs);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

export function getZonedDayStartMs(nowMs: number, timeZone: string): number {
  const p = getZonedDateParts(nowMs, timeZone);
  const targetLocalAsUtc = Date.UTC(p.year, p.month - 1, p.day, 0, 0, 0);
  const offsetNow = getTimezoneOffsetMinutesAt(nowMs, timeZone);
  let guess = targetLocalAsUtc - offsetNow * 60_000;
  // Refine once in case a DST boundary sits between midnight and nowMs
  const offsetAtGuess = getTimezoneOffsetMinutesAt(guess, timeZone);
  guess = targetLocalAsUtc - offsetAtGuess * 60_000;
  return guess;
}

export function getOffsetDayStartMs(nowMs: number, tzOffsetMinutes: number): number {
  const offsetMs = tzOffsetMinutes * 60_000;
  const shifted = new Date(nowMs + offsetMs);
  const midnightShifted = Date.UTC(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate(),
  );
  return midnightShifted - offsetMs;
}

export interface ResolvedTimezoneContext {
  timezone: string;
  tzOffsetMinutes: number;
  todayStartMs: number;
}

export function resolveTimezoneContext(
  nowMs: number,
  options: TimezoneOptions = {},
): ResolvedTimezoneContext {
  if (options.timezone && isValidTimeZone(options.timezone)) {
    const tzOffsetMinutes =
      options.tzOffsetMinutes ?? getTimezoneOffsetMinutesAt(nowMs, options.timezone);
    const todayStartMs =
      options.todayStartMs ?? getZonedDayStartMs(nowMs, options.timezone);
    return {
      timezone: options.timezone,
      tzOffsetMinutes,
      todayStartMs,
    };
  }

  if (typeof options.tzOffsetMinutes === 'number' && Number.isFinite(options.tzOffsetMinutes)) {
    const clampedOffset = Math.max(-720, Math.min(840, Math.round(options.tzOffsetMinutes)));
    const todayStartMs = options.todayStartMs ?? getOffsetDayStartMs(nowMs, clampedOffset);
    const sign = clampedOffset >= 0 ? '+' : '-';
    const absH = Math.floor(Math.abs(clampedOffset) / 60);
    const absM = Math.abs(clampedOffset) % 60;
    const label =
      clampedOffset === 0
        ? 'UTC'
        : `UTC${sign}${String(absH).padStart(2, '0')}${absM > 0 ? `:${String(absM).padStart(2, '0')}` : ''}`;
    return {
      timezone: label,
      tzOffsetMinutes: clampedOffset,
      todayStartMs,
    };
  }

  return {
    timezone: 'UTC',
    tzOffsetMinutes: 0,
    todayStartMs: options.todayStartMs ?? getUtcDayStartMs(nowMs),
  };
}

export function getLocalDayStartMs(nowMs: number, options: TimezoneOptions = {}): number {
  return resolveTimezoneContext(nowMs, options).todayStartMs;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatLocalDateKey(epochMs: number, options: TimezoneOptions = {}): string {
  if (options.timezone && isValidTimeZone(options.timezone)) {
    const p = getZonedDateParts(epochMs, options.timezone);
    return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
  }
  const offsetMs = (options.tzOffsetMinutes ?? 0) * 60_000;
  const d = new Date(epochMs + offsetMs);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

export interface AggregateTokensOptions extends TimezoneOptions {
  nowMs?: number;
  costBasis?: CostBasis;
}

export function aggregateTokenRecords(
  records: TokenUsageRecord[],
  options: AggregateTokensOptions = {},
): TokenUsageSummary[] {
  const nowMs = options.nowMs ?? Date.now();
  const costBasis: CostBasis = options.costBasis ?? 'api_equivalent';
  const todayStartMs = getLocalDayStartMs(nowMs, options);
  const cutoffs: Record<TokenUsagePeriod, number> = {
    today: todayStartMs,
    '7d': nowMs - 7 * DAY_MS,
    '30d': nowMs - 30 * DAY_MS,
  };

  const buckets = new Map<
    TokenUsagePeriod,
    {
      inputTokens: number;
      outputTokens: number;
      cacheTokens: number;
      costSum: number;
      hasKnownCost: boolean;
    }
  >();

  for (const period of TOKEN_PERIODS) {
    buckets.set(period, {
      inputTokens: 0,
      outputTokens: 0,
      cacheTokens: 0,
      costSum: 0,
      hasKnownCost: false,
    });
  }

  for (const record of records) {
    if (!Number.isFinite(record.timestampMs) || record.timestampMs > nowMs + FUTURE_SKEW_MS) {
      continue;
    }

    const input = Math.max(0, Math.round(record.inputTokens));
    const output = Math.max(0, Math.round(record.outputTokens));
    const cache = Math.max(
      0,
      Math.round((record.cacheReadTokens ?? 0) + (record.cacheCreationTokens ?? 0)),
    );
    const cost = estimateRecordCostUsd(record);

    for (const period of TOKEN_PERIODS) {
      if (record.timestampMs >= cutoffs[period]) {
        const bucket = buckets.get(period)!;
        bucket.inputTokens += input;
        bucket.outputTokens += output;
        bucket.cacheTokens += cache;
        if (cost !== null) {
          bucket.costSum += cost;
          bucket.hasKnownCost = true;
        }
      }
    }
  }

  return TOKEN_PERIODS.map((period) => {
    const bucket = buckets.get(period)!;
    const totalTokens = bucket.inputTokens + bucket.outputTokens + bucket.cacheTokens;
    const summary: TokenUsageSummary = {
      period,
      inputTokens: bucket.inputTokens,
      outputTokens: bucket.outputTokens,
      totalTokens,
      estimatedCostUsd: bucket.hasKnownCost ? Number(bucket.costSum.toFixed(4)) : null,
      costBasis,
    };
    if (bucket.cacheTokens > 0) {
      summary.cacheTokens = bucket.cacheTokens;
    }
    return summary;
  });
}

/** How far back the one-time history backfill reads: the months days are kept as days (server retention.ts). */
export const HISTORY_MONTHS = 13;

/**
 * The UTC date `months` months before `nowMs`, its day of month cut to that month's last (3/31 → 2/28):
 * never earlier on a later date, so a day the daily cron moved into its month (server dailyCutoff) never
 * reads as a day again. setUTCMonth ran 2/31 on to 3/3, then back to 3/1 the next day.
 */
export function monthsBackDay(nowMs: number, months: number): string {
  const d = new Date(nowMs);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() - months;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(d.getUTCDate(), last))).toISOString().slice(0, 10);
}

/**
 * The UTC days the history backfill covers (POST /v1/ingest/history): from `since` (HISTORY_MONTHS months
 * back, the days kept as days) up to, not including, `before`, the day after the sync's first one. A sync
 * sends the last 31 days by the hour (aggregateHourlyTokenBuckets), so that first day is only partly there.
 * Wherever a tool's day has real hours or a day row, the reads leave the history day out (server listHourlyBuckets).
 */
export function historyWindow(nowMs: number): { since: string; before: string } {
  return { since: monthsBackDay(nowMs, HISTORY_MONTHS), before: new Date(nowMs - 30 * DAY_MS).toISOString().slice(0, 10) };
}

export interface AggregateHourlyBucketsOptions {
  nowMs?: number;
  maxDays?: number;
  costBasis?: CostBasis;
}

/**
 * Aggregates raw token records into UTC hour-aligned buckets (`hourStartMs`) for server history storage
 * and arbitrary client-timezone daily/today re-aggregation.
 */
export function aggregateHourlyTokenBuckets(
  records: TokenUsageRecord[],
  options: AggregateHourlyBucketsOptions = {},
): HourlyTokenBucket[] {
  const nowMs = options.nowMs ?? Date.now();
  const maxDays = options.maxDays ?? 31;
  const costBasis: CostBasis = options.costBasis ?? 'api_equivalent';
  const minCutoff = Math.floor((nowMs - maxDays * DAY_MS) / HOUR_MS) * HOUR_MS;

  const byHour = new Map<
    number,
    {
      inputTokens: number;
      outputTokens: number;
      cacheTokens: number;
      costSum: number;
      hasKnownCost: boolean;
    }
  >();

  for (const record of records) {
    if (!Number.isFinite(record.timestampMs) || record.timestampMs > nowMs + FUTURE_SKEW_MS) {
      continue;
    }
    const hourStartMs = Math.floor(record.timestampMs / HOUR_MS) * HOUR_MS;
    if (hourStartMs < minCutoff || hourStartMs < 0) continue;

    const input = Math.max(0, Math.round(record.inputTokens));
    const output = Math.max(0, Math.round(record.outputTokens));
    const cache = Math.max(
      0,
      Math.round((record.cacheReadTokens ?? 0) + (record.cacheCreationTokens ?? 0)),
    );
    const cost = estimateRecordCostUsd(record);
    if (input + output + cache === 0 && (cost === null || cost === 0)) continue;

    let acc = byHour.get(hourStartMs);
    if (!acc) {
      acc = {
        inputTokens: 0,
        outputTokens: 0,
        cacheTokens: 0,
        costSum: 0,
        hasKnownCost: false,
      };
      byHour.set(hourStartMs, acc);
    }
    acc.inputTokens += input;
    acc.outputTokens += output;
    acc.cacheTokens += cache;
    if (cost !== null) {
      acc.costSum += cost;
      acc.hasKnownCost = true;
    }
  }

  return [...byHour.entries()]
    .sort((a, b) => a[0] - b[0])
    .slice(-768)
    .map(([hourStartMs, acc]) => {
      const totalTokens = acc.inputTokens + acc.outputTokens + acc.cacheTokens;
      const bucket: HourlyTokenBucket = {
        hourStartMs,
        inputTokens: acc.inputTokens,
        outputTokens: acc.outputTokens,
        totalTokens,
        estimatedCostUsd: acc.hasKnownCost ? Number(acc.costSum.toFixed(4)) : null,
        costBasis,
      };
      if (acc.cacheTokens > 0) {
        bucket.cacheTokens = acc.cacheTokens;
      }
      return bucket;
    });
}

/**
 * The name a record's tokens count under per model: the log's id without its release date
 * (`claude-sonnet-4-5-20250929` and `claude-sonnet-4-5` are one line), UNKNOWN_MODEL when the log
 * named none or something that is not a model id.
 */
export function modelDayName(record: Pick<TokenUsageRecord, 'model' | 'modelGuessed'>): string {
  const name = record.modelGuessed ? '' : (record.model ?? '').trim().replace(/(?:[-@]20\d{6}|-20\d\d-\d\d-\d\d)$/, '');
  // Log text going out: anything the zero-credential scan would stop counts as unknown, never fails the collector.
  return MODEL_NAME.test(name) && !ID_LIKE.test(name) && isSensitiveDataFree(name) ? name : UNKNOWN_MODEL;
}

/**
 * Each model's tokens per UTC day over the last `maxDays` (#252): the same records as the hourly
 * buckets, so a day's models add up to that day's hours. A day keeps its MAX_MODELS_PER_DAY - 1
 * busiest models and puts the rest together as OTHER_MODELS.
 */
export function aggregateModelDays(records: TokenUsageRecord[], options: { nowMs?: number; maxDays?: number } = {}): ModelDayTokens[] {
  const nowMs = options.nowMs ?? Date.now();
  const minCutoff = Math.floor((nowMs - (options.maxDays ?? 31) * DAY_MS) / HOUR_MS) * HOUR_MS;
  type Acc = { inputTokens: number; outputTokens: number; cacheTokens: number; costSum: number; hasKnownCost: boolean };
  const byDay = new Map<string, Map<string, Acc>>();
  const add = (models: Map<string, Acc>, model: string, a: Acc) => {
    const acc = models.get(model) ?? { inputTokens: 0, outputTokens: 0, cacheTokens: 0, costSum: 0, hasKnownCost: false };
    acc.inputTokens += a.inputTokens;
    acc.outputTokens += a.outputTokens;
    acc.cacheTokens += a.cacheTokens;
    acc.costSum += a.costSum;
    acc.hasKnownCost ||= a.hasKnownCost;
    models.set(model, acc);
  };
  for (const record of records) {
    // The same records the hourly buckets take, so the two always add up alike.
    if (!Number.isFinite(record.timestampMs) || record.timestampMs > nowMs + FUTURE_SKEW_MS) continue;
    const hourStartMs = Math.floor(record.timestampMs / HOUR_MS) * HOUR_MS;
    if (hourStartMs < minCutoff || hourStartMs < 0) continue;
    const input = Math.max(0, Math.round(record.inputTokens));
    const output = Math.max(0, Math.round(record.outputTokens));
    const cache = Math.max(0, Math.round((record.cacheReadTokens ?? 0) + (record.cacheCreationTokens ?? 0)));
    const cost = estimateRecordCostUsd(record);
    if (input + output + cache === 0 && (cost === null || cost === 0)) continue;
    const day = new Date(hourStartMs).toISOString().slice(0, 10);
    const models = byDay.get(day) ?? new Map<string, Acc>();
    byDay.set(day, models);
    add(models, modelDayName(record), { inputTokens: input, outputTokens: output, cacheTokens: cache, costSum: cost ?? 0, hasKnownCost: cost !== null });
  }
  const total = (a: Acc) => a.inputTokens + a.outputTokens + a.cacheTokens;
  return [...byDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([day, models]) => {
      let ranked = [...models.entries()].sort(([an, a], [bn, b]) => total(b) - total(a) || an.localeCompare(bn));
      if (ranked.length > MAX_MODELS_PER_DAY) {
        const kept = ranked.slice(0, MAX_MODELS_PER_DAY - 1).filter(([name]) => name !== OTHER_MODELS);
        const rest = new Map<string, Acc>();
        for (const [name, acc] of ranked) if (!kept.some(([k]) => k === name)) add(rest, OTHER_MODELS, acc);
        ranked = [...kept, ...rest];
      }
      return ranked.map(([model, acc]): ModelDayTokens => ({
        day,
        model,
        inputTokens: acc.inputTokens,
        outputTokens: acc.outputTokens,
        ...(acc.cacheTokens > 0 ? { cacheTokens: acc.cacheTokens } : {}),
        totalTokens: total(acc),
        estimatedCostUsd: acc.hasKnownCost ? Number(acc.costSum.toFixed(4)) : null,
      }));
    });
}

export interface FreshnessResult {
  ageMs: number;
  isStale: boolean;
}

export function computeFreshness(
  updatedAt: number,
  nowMs = Date.now(),
  staleThresholdMs = DEFAULT_STALE_THRESHOLD_MS,
): FreshnessResult {
  const ageMs = Math.max(0, Math.round(nowMs - updatedAt));
  return {
    ageMs,
    isStale: ageMs >= staleThresholdMs,
  };
}

export function isSnapshotStale(
  snapshot: Pick<ProviderSnapshot, 'updatedAt'>,
  nowMs = Date.now(),
  staleThresholdMs = DEFAULT_STALE_THRESHOLD_MS,
): boolean {
  return computeFreshness(snapshot.updatedAt, nowMs, staleThresholdMs).isStale;
}

/**
 * Evaluates a single usage window honestly:
 * - If `resetsAt !== null && resetsAt <= nowMs`, returns `windowStatus: 'reset_elapsed'`
 *   WITHOUT faking `usedPercent` to 0 so the UI can clearly state
 *   "리셋 지남 · 마지막 기록 N% (M시간 전)".
 * - Else if the snapshot is stale (`nowMs - snapshotUpdatedAt >= staleThresholdMs`),
 *   returns `windowStatus: 'stale'`.
 * - Otherwise returns `windowStatus: 'active'`.
 */
export function evaluateUsageWindow(
  window: UsageWindow,
  snapshotUpdatedAt: number,
  nowMs = Date.now(),
  staleThresholdMs = DEFAULT_STALE_THRESHOLD_MS,
): EvaluatedUsageWindow {
  const clampedUsed = Math.min(100, Math.max(0, Number(window.usedPercent.toFixed(2))));
  const remainingPercent = Number((100 - clampedUsed).toFixed(2));
  const freshness = computeFreshness(snapshotUpdatedAt, nowMs, staleThresholdMs);

  let windowStatus: WindowStatus;
  let resetInMs: number | null = null;
  let resetElapsedMs: number | null = null;

  if (window.resetsAt !== null && window.resetsAt <= nowMs) {
    windowStatus = 'reset_elapsed';
    resetElapsedMs = Math.max(0, Math.round(nowMs - window.resetsAt));
  } else {
    if (window.resetsAt !== null) {
      resetInMs = Math.max(0, Math.round(window.resetsAt - nowMs));
    }
    windowStatus = freshness.isStale ? 'stale' : 'active';
  }

  return {
    key: window.key,
    label: window.label,
    usedPercent: clampedUsed,
    remainingPercent,
    resetsAt: window.resetsAt,
    windowStatus,
    resetInMs,
    resetElapsedMs,
  };
}

const WINDOW_ORDER = ['session_5h', 'weekly_7d', 'monthly_30d'];
const SESSION_KEY = /^session_\d{1,2}h$/;
/** A `session_<n>h` window (Grok's 2 hours) ranks where the 5-hour one does. */
const windowRankKey = (key: string) => (SESSION_KEY.test(key) ? 'session_5h' : key);

export function selectPrimaryWindow(
  windows: UsageWindow[],
  options: { snapshotUpdatedAt?: number; nowMs?: number; staleThresholdMs?: number } = {},
): PrimaryWindowView | null {
  if (windows.length === 0) {
    return null;
  }

  const nowMs = options.nowMs ?? Date.now();
  const snapshotUpdatedAt = options.snapshotUpdatedAt ?? nowMs;
  const staleThresholdMs = options.staleThresholdMs ?? DEFAULT_STALE_THRESHOLD_MS;

  const evaluated: EvaluatedUsageWindow[] = windows.map((w) =>
    'windowStatus' in w
      ? (w as EvaluatedUsageWindow)
      : evaluateUsageWindow(w, snapshotUpdatedAt, nowMs, staleThresholdMs),
  );

  let chosen = evaluated[0]!;
  for (const key of WINDOW_ORDER) {
    const match = evaluated.find((w) => windowRankKey(w.key) === key);
    if (match) {
      chosen = match;
      break;
    }
  }

  return {
    key: chosen.key,
    label: chosen.label,
    usedPercent: chosen.usedPercent,
    remainingPercent: chosen.remainingPercent,
    resetsAt: chosen.resetsAt,
    windowStatus: chosen.windowStatus,
    resetInMs: chosen.resetInMs,
    resetElapsedMs: chosen.resetElapsedMs,
  };
}

export interface StoredDeviceSnapshot {
  deviceId: string;
  snapshot: ProviderSnapshot;
  /** When the server last stored it (newer means the collector's current choice of key). */
  ingestedAt?: number;
  /** When its limits were read, when before `snapshot.updatedAt`: kept from a read that later failed (#302). */
  limitsAt?: number;
}

/** A week: how long limits kept without a reset time stand (the longest regular window). */
const KEPT_WITHOUT_RESET_MS = 7 * DAY_MS;

/**
 * Whether limits kept from a read that later failed (#302) are over: every one of them has reset, so
 * no number in them is true any more (one without a reset time: a week after the read). Until then
 * they show as any reading, then grey with the stopped line from an hour (#262); after, the card
 * has them no more, nor their plan (a PC signed out keeps no card or plan check forever).
 */
export function keptLimitsOver(windows: ReadonlyArray<{ resetsAt: number | null }>, limitsAt: number, nowMs: number): boolean {
  return windows.every((w) => (w.resetsAt ?? limitsAt + KEPT_WITHOUT_RESET_MS) <= nowMs);
}

/**
 * A PC's local log is one stream per tool (Claude Code, Codex, Antigravity), whatever key it was
 * filed under. If it ever sits under two keys (a sync that keyed it differently, stored before the
 * server folded such rows on ingest), only the key of its newest snapshot keeps the tokens; an older
 * key keeps its limits and gives up the hours, and only hours the newer key lacks move over.
 * Counted once, on one card: no account and no period is ever counted twice.
 */
export function oneKeyPerLocalLog(
  records: StoredDeviceSnapshot[],
  buckets: StoredHourlyBucketRecord[],
): { records: StoredDeviceSnapshot[]; buckets: StoredHourlyBucketRecord[] } {
  const stream = (deviceId: string, providerId: string, sourceType: string) => `${deviceId}::${providerId}::${sourceType}`;
  const when = (r: StoredDeviceSnapshot) => r.ingestedAt ?? r.snapshot.updatedAt;
  const current = new Map<string, StoredDeviceSnapshot>();
  for (const r of records) {
    if (r.snapshot.sourceType !== 'cli' || !(r.snapshot.tokens?.length || r.snapshot.hourlyBuckets?.length)) continue;
    const id = stream(r.deviceId, r.snapshot.providerId, r.snapshot.sourceType);
    const prev = current.get(id);
    if (!prev || when(r) > when(prev)) current.set(id, r);
  }
  const keyOf = (id: string) => current.get(id)?.snapshot.accountKey ?? '';
  const superseded = (deviceId: string, providerId: string, sourceType: string, accountKey?: string) => {
    const id = stream(deviceId, providerId, sourceType);
    return sourceType === 'cli' && current.has(id) && keyOf(id) !== (accountKey ?? '');
  };

  const kept: StoredDeviceSnapshot[] = [];
  for (const r of records) {
    const s = r.snapshot;
    if (!superseded(r.deviceId, s.providerId, s.sourceType, s.accountKey)) {
      kept.push(r);
      continue;
    }
    if (s.windows.length === 0 && !s.balance) continue;
    const { tokens: _tokens, hourlyBuckets: _hours, ...limitsOnly } = s;
    kept.push({ ...r, snapshot: limitsOnly });
  }

  const held = new Set<string>();
  for (const b of buckets) {
    if (!superseded(b.deviceId, b.providerId, b.sourceType, b.accountKey)) held.add(`${stream(b.deviceId, b.providerId, b.sourceType)}::${b.bucket.hourStartMs}`);
  }
  const moved: StoredHourlyBucketRecord[] = [];
  for (const b of buckets) {
    if (!superseded(b.deviceId, b.providerId, b.sourceType, b.accountKey)) {
      moved.push(b);
      continue;
    }
    const hour = `${stream(b.deviceId, b.providerId, b.sourceType)}::${b.bucket.hourStartMs}`;
    if (held.has(hour)) continue;
    held.add(hour);
    const key = keyOf(stream(b.deviceId, b.providerId, b.sourceType));
    const { accountKey: _old, ...rest } = b;
    moved.push(key ? { ...rest, accountKey: key } : rest);
  }
  return { records: kept, buckets: moved };
}

/**
 * One service, one token row, unless every PC can name its account. Claude Code's logs never say
 * which account served a request: a PC with several accounts files them under "All accounts", a PC
 * with one under that account, and side by side that read as two accounts (2026-11-30, item 57).
 * When any PC log of a service names no account, every PC log of that service joins the "All
 * accounts" card; limits stay on their own cards, and each token is still counted once.
 */
export function poolUnattributedLogs(
  records: StoredDeviceSnapshot[],
  buckets: StoredHourlyBucketRecord[],
): { records: StoredDeviceSnapshot[]; buckets: StoredHourlyBucketRecord[] } {
  const groupOf = (s: ProviderSnapshot) => resolveProviderGroup(s.providerId, s.providerGroup);
  const isLog = (s: ProviderSnapshot) => s.sourceType === 'cli' && Boolean(s.tokens?.length || s.hourlyBuckets?.length);
  const keys = new Map<string, Set<string>>();
  for (const { snapshot: s } of records) {
    if (isLog(s)) keys.set(groupOf(s), (keys.get(groupOf(s)) ?? new Set<string>()).add(s.accountKey ?? DEFAULT_ACCOUNT_KEY));
  }
  const pooled = new Set(
    [...keys].filter(([, k]) => k.size > 1 && (k.has(ALL_ACCOUNTS_KEY) || k.has(DEFAULT_ACCOUNT_KEY))).map(([group]) => group),
  );
  if (pooled.size === 0) return { records, buckets };

  const moved = new Set<string>();
  const out = records.flatMap((r): StoredDeviceSnapshot[] => {
    const s = r.snapshot;
    if (!isLog(s) || !pooled.has(groupOf(s)) || s.accountKey === ALL_ACCOUNTS_KEY) return [r];
    moved.add(sourceKey(r.deviceId, s.providerId, s.sourceType, s.accountKey));
    const { tokens, hourlyBuckets, accountKey: _key, accountLabel: _label, planLabel: _plan, balance, windows, ...common } = s;
    const pool: StoredDeviceSnapshot = {
      ...r,
      snapshot: {
        ...common,
        accountKey: ALL_ACCOUNTS_KEY,
        accountLabel: 'All accounts',
        windows: [],
        ...(tokens ? { tokens } : {}),
        ...(hourlyBuckets ? { hourlyBuckets } : {}),
      },
    };
    if (windows.length === 0 && !balance) return [pool];
    const { tokens: _t, hourlyBuckets: _h, ...limitsOnly } = s;
    return [pool, { ...r, snapshot: limitsOnly }];
  });
  return {
    records: out,
    buckets: buckets.map((b) =>
      moved.has(sourceKey(b.deviceId, b.providerId, b.sourceType, b.accountKey)) ? { ...b, accountKey: ALL_ACCOUNTS_KEY } : b,
    ),
  };
}

export interface StoredHourlyBucketRecord {
  deviceId: string;
  providerId: string;
  providerGroup: string;
  sourceType: SourceType;
  /** Absent for sources that name no account. */
  accountKey?: string;
  bucket: HourlyTokenBucket;
  /** A day the history backfill sent (history_days, read where no real tokens are): its models were never recorded. */
  history?: true;
}

const SOURCE_WINDOW_PRIORITY: Record<SourceType, number> = {
  extension: 5,
  cli: 4,
  mobile_webview: 3,
  orca_plugin: 2,
  api_key: 1,
};

/**
 * Local per-device log collectors (`cli`, `orca_plugin`) hold distinct usage per machine,
 * so multi-device tokens are summed. Account-wide API collectors (`api_key`, `extension`, `mobile_webview`)
 * report global usage, so only the freshest snapshot is kept to avoid multi-device double-counting.
 */
function isAdditiveAcrossDevices(sourceType: SourceType): boolean {
  return sourceType === 'cli' || sourceType === 'orca_plugin';
}

/** One collector's stream: a device, a channel, and the account it reports for. */
function sourceKey(deviceId: string, providerId: string, sourceType: string, accountKey?: string): string {
  return `${deviceId}::${providerId}::${sourceType}::${accountKey ?? ''}`;
}

function chooseMergedDisplayName(group: string, items: StoredDeviceSnapshot[]): string {
  const label = PROVIDER_GROUP_LABELS[group];
  if (label) return label;
  const sorted = [...items].sort((a, b) => {
    const pDiff =
      (SOURCE_WINDOW_PRIORITY[b.snapshot.sourceType] ?? 0) -
      (SOURCE_WINDOW_PRIORITY[a.snapshot.sourceType] ?? 0);
    if (pDiff !== 0) return pDiff;
    return b.snapshot.updatedAt - a.snapshot.updatedAt;
  });
  return sorted[0]?.snapshot.displayName ?? group;
}

function computeTokensFromHourlyBuckets(
  buckets: HourlyTokenBucket[],
  nowMs: number,
  todayStartMs: number,
): { summaries: TokenUsageSummary[]; costBreakdown: PeriodCostBreakdown[] } {
  const cutoffs: Record<TokenUsagePeriod, number> = {
    today: todayStartMs,
    '7d': nowMs - 7 * DAY_MS,
    '30d': nowMs - 30 * DAY_MS,
  };

  const periodAcc = new Map<
    TokenUsagePeriod,
    {
      inputTokens: number;
      outputTokens: number;
      cacheTokens: number;
      billedUsd: number;
      apiEquivalentUsd: number;
      hasBilled: boolean;
      hasApiEq: boolean;
    }
  >();

  for (const period of TOKEN_PERIODS) {
    periodAcc.set(period, {
      inputTokens: 0,
      outputTokens: 0,
      cacheTokens: 0,
      billedUsd: 0,
      apiEquivalentUsd: 0,
      hasBilled: false,
      hasApiEq: false,
    });
  }

  for (const bucket of buckets) {
    if (bucket.hourStartMs > nowMs + HOUR_MS) continue;
    for (const period of TOKEN_PERIODS) {
      // Include buckets overlapping the period window
      if (bucket.hourStartMs + HOUR_MS > cutoffs[period]) {
        const acc = periodAcc.get(period)!;
        acc.inputTokens += bucket.inputTokens;
        acc.outputTokens += bucket.outputTokens;
        acc.cacheTokens += bucket.cacheTokens ?? 0;
        if (bucket.estimatedCostUsd !== null) {
          if (bucket.costBasis === 'billed') {
            acc.billedUsd += bucket.estimatedCostUsd;
            acc.hasBilled = true;
          } else {
            acc.apiEquivalentUsd += bucket.estimatedCostUsd;
            acc.hasApiEq = true;
          }
        }
      }
    }
  }

  const summaries: TokenUsageSummary[] = TOKEN_PERIODS.map((period) => {
    const acc = periodAcc.get(period)!;
    const totalTokens = acc.inputTokens + acc.outputTokens + acc.cacheTokens;
    const hasCost = acc.hasBilled || acc.hasApiEq;
    const costBasis: CostBasis = acc.hasBilled && !acc.hasApiEq ? 'billed' : 'api_equivalent';
    const costSum = acc.billedUsd + acc.apiEquivalentUsd;
    const summary: TokenUsageSummary = {
      period,
      inputTokens: acc.inputTokens,
      outputTokens: acc.outputTokens,
      totalTokens,
      estimatedCostUsd: hasCost ? Number(costSum.toFixed(4)) : null,
      costBasis,
    };
    if (acc.cacheTokens > 0) {
      summary.cacheTokens = acc.cacheTokens;
    }
    return summary;
  });

  const costBreakdown: PeriodCostBreakdown[] = TOKEN_PERIODS.map((period) => {
    const acc = periodAcc.get(period)!;
    return {
      period,
      billedUsd: Number(acc.billedUsd.toFixed(4)),
      apiEquivalentUsd: Number(acc.apiEquivalentUsd.toFixed(4)),
    };
  });

  return { summaries, costBreakdown };
}

function mergeTokenSummariesList(
  tokenSets: TokenUsageSummary[][],
): { summaries: TokenUsageSummary[]; costBreakdown: PeriodCostBreakdown[] } {
  const periodAcc = new Map<
    TokenUsagePeriod,
    {
      inputTokens: number;
      outputTokens: number;
      cacheTokens: number;
      totalTokens: number;
      billedUsd: number;
      apiEquivalentUsd: number;
      hasBilled: boolean;
      hasApiEq: boolean;
    }
  >();

  for (const period of TOKEN_PERIODS) {
    periodAcc.set(period, {
      inputTokens: 0,
      outputTokens: 0,
      cacheTokens: 0,
      totalTokens: 0,
      billedUsd: 0,
      apiEquivalentUsd: 0,
      hasBilled: false,
      hasApiEq: false,
    });
  }

  for (const list of tokenSets) {
    for (const item of list) {
      const acc = periodAcc.get(item.period);
      if (!acc) continue;
      acc.inputTokens += item.inputTokens;
      acc.outputTokens += item.outputTokens;
      acc.cacheTokens += item.cacheTokens ?? 0;
      acc.totalTokens += item.totalTokens;
      if (item.estimatedCostUsd !== null) {
        if (item.costBasis === 'billed') {
          acc.billedUsd += item.estimatedCostUsd;
          acc.hasBilled = true;
        } else {
          acc.apiEquivalentUsd += item.estimatedCostUsd;
          acc.hasApiEq = true;
        }
      }
    }
  }

  const summaries: TokenUsageSummary[] = TOKEN_PERIODS.map((period) => {
    const acc = periodAcc.get(period)!;
    const hasCost = acc.hasBilled || acc.hasApiEq;
    const costBasis: CostBasis = acc.hasBilled && !acc.hasApiEq ? 'billed' : 'api_equivalent';
    const summary: TokenUsageSummary = {
      period,
      inputTokens: acc.inputTokens,
      outputTokens: acc.outputTokens,
      totalTokens: acc.totalTokens,
      estimatedCostUsd: hasCost ? Number((acc.billedUsd + acc.apiEquivalentUsd).toFixed(4)) : null,
      costBasis,
    };
    if (acc.cacheTokens > 0) {
      summary.cacheTokens = acc.cacheTokens;
    }
    return summary;
  });

  const costBreakdown: PeriodCostBreakdown[] = TOKEN_PERIODS.map((period) => {
    const acc = periodAcc.get(period)!;
    return {
      period,
      billedUsd: Number(acc.billedUsd.toFixed(4)),
      apiEquivalentUsd: Number(acc.apiEquivalentUsd.toFixed(4)),
    };
  });

  return { summaries, costBreakdown };
}

function redactCostFromSummaries(
  summaries: TokenUsageSummary[] | undefined,
): TokenUsageSummary[] | undefined {
  if (!summaries) return undefined;
  return summaries.map((s) => ({
    ...s,
    estimatedCostUsd: null,
  }));
}

export interface BuildMergedSummaryOptions extends TimezoneOptions {
  nowMs?: number;
  staleThresholdMs?: number;
  /** Optional provider group or providerId allow-list filter. */
  filterProviders?: string[];
  /** Number of days to emit in `dailyHistory` (default 30, max 371). */
  historyDays?: number;
  /** Optional stored hourly buckets (from D1/SQLite) used for timezone-aware `today` & `dailyHistory`. */
  hourlyBuckets?: StoredHourlyBucketRecord[];
  /** When true, strips USD cost numbers from the response (for public/hideCost embeds). */
  hideCost?: boolean;
  /** Adds `apiCostByGroup` to each day (the share card; only clients that know the key ask). */
  costByGroup?: boolean;
  /** Adds `limitsStopped` to a card whose limits stopped coming (#257; only clients that know the key ask). */
  limitsStopped?: boolean;
  /** Adds `diary`, the scene the phone's 'Today in Words' widget tells (diary.ts; its owner's phone alone asks). */
  diary?: boolean;
}

/** Every stored hour counted once: a PC's own logs add up across devices; an account-wide source (an API key) counts its biggest reading per hour. */
export function countedOnce(hourlyBuckets: StoredHourlyBucketRecord[]): StoredHourlyBucketRecord[] {
  const effectiveBuckets: StoredHourlyBucketRecord[] = [];
  const nonAdditiveLatest = new Map<string, StoredHourlyBucketRecord>();
  for (const rec of hourlyBuckets) {
    if (isAdditiveAcrossDevices(rec.sourceType)) {
      effectiveBuckets.push(rec);
    } else {
      const key = `${rec.providerId}::${rec.sourceType}::${rec.accountKey ?? ''}::${rec.bucket.hourStartMs}`;
      const prev = nonAdditiveLatest.get(key);
      if (!prev || rec.bucket.totalTokens >= prev.bucket.totalTokens) {
        nonAdditiveLatest.set(key, rec);
      }
    }
  }
  effectiveBuckets.push(...nonAdditiveLatest.values());
  return effectiveBuckets;
}

export function buildDailyHistory(
  hourlyBuckets: StoredHourlyBucketRecord[],
  options: {
    nowMs: number;
    days: number;
    timezone?: string;
    tzOffsetMinutes?: number;
    hideCost?: boolean;
    costByGroup?: boolean;
  },
): DailyHistoryPoint[] {
  const days = Math.max(1, Math.min(371, Math.round(options.days)));
  const tzOpts: TimezoneOptions = {
    timezone: options.timezone,
    tzOffsetMinutes: options.tzOffsetMinutes,
  };

  const effectiveBuckets = countedOnce(hourlyBuckets);

  // Build ordered date keys for the last `days` calendar days ending at local today
  const todayStart = getLocalDayStartMs(options.nowMs, tzOpts);
  const dateOrder: string[] = [];
  const byDate = new Map<string, DailyHistoryPoint>();

  for (let offset = days - 1; offset >= 0; offset -= 1) {
    // Sample midday of each target day to stay resilient to 23h/25h DST days
    const sampleMs = todayStart - offset * DAY_MS + 12 * HOUR_MS;
    const key = formatLocalDateKey(sampleMs, tzOpts);
    if (!byDate.has(key)) {
      dateOrder.push(key);
      byDate.set(key, {
        date: key,
        inputTokens: 0,
        outputTokens: 0,
        cacheTokens: 0,
        totalTokens: 0,
        billedCostUsd: 0,
        apiEquivalentCostUsd: 0,
      });
    }
  }

  for (const { bucket, providerGroup } of effectiveBuckets) {
    const key = formatLocalDateKey(bucket.hourStartMs, tzOpts);
    const point = byDate.get(key);
    if (!point) continue;
    point.inputTokens += bucket.inputTokens;
    point.outputTokens += bucket.outputTokens;
    point.cacheTokens += bucket.cacheTokens ?? 0;
    point.totalTokens += bucket.totalTokens;
    if (bucket.totalTokens > 0) {
      point.tokensByGroup ??= {};
      point.tokensByGroup[providerGroup] =
        (point.tokensByGroup[providerGroup] ?? 0) + bucket.totalTokens;
    }
    if (!options.hideCost && bucket.estimatedCostUsd !== null) {
      if (bucket.costBasis === 'billed') {
        point.billedCostUsd += bucket.estimatedCostUsd;
      } else {
        point.apiEquivalentCostUsd += bucket.estimatedCostUsd;
        if (options.costByGroup) {
          point.apiCostByGroup ??= {};
          point.apiCostByGroup[providerGroup] = (point.apiCostByGroup[providerGroup] ?? 0) + bucket.estimatedCostUsd;
        }
      }
    }
  }

  return dateOrder.map((key) => {
    const p = byDate.get(key)!;
    return {
      ...p,
      billedCostUsd: Number(p.billedCostUsd.toFixed(4)),
      apiEquivalentCostUsd: Number(p.apiEquivalentCostUsd.toFixed(4)),
      ...(p.apiCostByGroup
        ? { apiCostByGroup: Object.fromEntries(Object.entries(p.apiCostByGroup).map(([g, usd]) => [g, Number(usd.toFixed(4))])) }
        : {}),
    };
  });
}

/**
 * Merges multi-device, multi-channel snapshots by `providerGroup` with deterministic policies:
 * 1. Same `(deviceId, providerId, sourceType)` -> latest `updatedAt` overwrites.
 * 2. Multi-device `cli`/`orca_plugin` token counts -> summed across devices.
 * 3. Multi-device `api_key` token counts -> freshest device snapshot selected (avoids org double-count).
 * 4. Shared subscription `windows` (e.g. `claude` web + `claude_code` CLI, or multi-device `codex`) ->
 *    selects freshest window per `key` (preferring active non-expired over reset_elapsed, then latest `updatedAt`).
 * 5. Preserves every contributing source in `sources[]` and evaluates `windowStatus` honestly.
 */
export function buildMergedWidgetSummary(
  records: StoredDeviceSnapshot[],
  options: BuildMergedSummaryOptions = {},
): WidgetSummaryResponse {
  const nowMs = options.nowMs ?? Date.now();
  const staleThresholdMs = options.staleThresholdMs ?? DEFAULT_STALE_THRESHOLD_MS;
  const tzCtx = resolveTimezoneContext(nowMs, options);
  const historyDays = options.historyDays ?? 30;
  const hideCost = options.hideCost ?? false;

  // Step 0: a PC tool's log counts once, under one key (oneKeyPerLocalLog), and a service's PC logs
  // share one card when any of them names no account (poolUnattributedLogs).
  const once = oneKeyPerLocalLog(records, options.hourlyBuckets ?? []);
  const oneKey = poolUnattributedLogs(once.records, once.buckets);
  records = oneKey.records;
  const hourlyBuckets = options.hourlyBuckets ? oneKey.buckets : undefined;
  // When each device last sent anything (the server's receipt; a PC log's own time is its last use).
  const deviceSeenAt = new Map<string, number>();
  for (const r of options.limitsStopped || options.diary ? records : []) {
    deviceSeenAt.set(r.deviceId, Math.max(deviceSeenAt.get(r.deviceId) ?? 0, r.ingestedAt ?? r.snapshot.updatedAt));
  }

  // Step 1: Deduplicate identical (deviceId, providerId, sourceType, account) keeping newest updatedAt
  const dedupedByKey = new Map<string, StoredDeviceSnapshot>();
  for (const record of records) {
    const key = sourceKey(record.deviceId, record.snapshot.providerId, record.snapshot.sourceType, record.snapshot.accountKey);
    const existing = dedupedByKey.get(key);
    if (!existing || record.snapshot.updatedAt >= existing.snapshot.updatedAt) {
      dedupedByKey.set(key, record);
    }
  }

  const filterSet =
    options.filterProviders && options.filterProviders.length > 0
      ? new Set(options.filterProviders)
      : null;

  // Group records by resolved providerGroup, one card per account when sources name one
  const grouped = new Map<string, StoredDeviceSnapshot[]>();
  for (const record of dedupedByKey.values()) {
    const group = resolveProviderGroup(record.snapshot.providerId, record.snapshot.providerGroup);
    if (filterSet && !filterSet.has(group) && !filterSet.has(record.snapshot.providerId)) {
      continue;
    }
    const cardKey = `${group}\n${record.snapshot.accountKey ?? ''}`;
    const list = grouped.get(cardKey) ?? [];
    list.push(record);
    grouped.set(cardKey, list);
  }

  // Index hourly buckets per (deviceId, providerId, sourceType) and per group
  const bucketIndexBySource = new Map<string, HourlyTokenBucket[]>();
  const filteredBuckets: StoredHourlyBucketRecord[] = [];
  const allInputBuckets: StoredHourlyBucketRecord[] = [];

  if (hourlyBuckets && hourlyBuckets.length > 0) {
    allInputBuckets.push(...hourlyBuckets);
  } else {
    // Fall back to inline hourlyBuckets attached to snapshots
    for (const rec of dedupedByKey.values()) {
      if (!rec.snapshot.hourlyBuckets?.length) continue;
      const group = resolveProviderGroup(rec.snapshot.providerId, rec.snapshot.providerGroup);
      for (const bucket of rec.snapshot.hourlyBuckets) {
        allInputBuckets.push({
          deviceId: rec.deviceId,
          providerId: rec.snapshot.providerId,
          providerGroup: group,
          sourceType: rec.snapshot.sourceType,
          ...(rec.snapshot.accountKey ? { accountKey: rec.snapshot.accountKey } : {}),
          bucket,
        });
      }
    }
  }

  for (const item of allInputBuckets) {
    if (filterSet && !filterSet.has(item.providerGroup) && !filterSet.has(item.providerId)) {
      continue;
    }
    filteredBuckets.push(item);
    const key = sourceKey(item.deviceId, item.providerId, item.sourceType, item.accountKey);
    const list = bucketIndexBySource.get(key) ?? [];
    list.push(item.bucket);
    bucketIndexBySource.set(key, list);
  }

  const providers: WidgetProviderView[] = [];

  for (const items of grouped.values()) {
    // Sort sources newest first
    const sortedSources = [...items].sort((a, b) => b.snapshot.updatedAt - a.snapshot.updatedAt);
    const head = sortedSources[0]!.snapshot;
    const group = resolveProviderGroup(head.providerId, head.providerGroup);
    const accountKey = head.accountKey;
    const accountLabel = sortedSources.find((item) => item.snapshot.accountLabel)?.snapshot
      .accountLabel;

    // Build source details. A source's limits are as old as their read (#302), its tokens as its snapshot.
    const limitsAtOf = new Map<ProviderSourceDetail, number>();
    const sourceDetails: ProviderSourceDetail[] = sortedSources.map((item) => {
      const snap = item.snapshot;
      const freshness = computeFreshness(snap.updatedAt, nowMs, staleThresholdMs);
      const limitsAt = Math.min(item.limitsAt ?? snap.updatedAt, snap.updatedAt);
      const over = item.limitsAt !== undefined && keptLimitsOver(snap.windows, limitsAt, nowMs);
      const planLabel = over ? undefined : snap.planLabel;
      const evalWindows = (over ? [] : snap.windows).map((w) =>
        evaluateUsageWindow(w, limitsAt, nowMs, staleThresholdMs),
      );
      const srcKey = sourceKey(item.deviceId, snap.providerId, snap.sourceType, snap.accountKey);
      const srcBuckets = bucketIndexBySource.get(srcKey);
      let resolvedTokens = snap.tokens;
      if (srcBuckets && srcBuckets.length > 0) {
        resolvedTokens = computeTokensFromHourlyBuckets(
          srcBuckets,
          nowMs,
          tzCtx.todayStartMs,
        ).summaries;
      }
      if (hideCost) {
        resolvedTokens = redactCostFromSummaries(resolvedTokens);
      }

      const detail: ProviderSourceDetail = {
        deviceId: item.deviceId,
        providerId: snap.providerId,
        displayName: snap.displayName,
        sourceType: snap.sourceType,
        ...(planLabel ? { planLabel } : {}),
        updatedAt: snap.updatedAt,
        isStale: freshness.isStale,
        ageMs: freshness.ageMs,
        windows: evalWindows,
        ...(resolvedTokens ? { tokens: resolvedTokens } : {}),
        ...(snap.balance ? { balance: snap.balance } : {}),
      };
      limitsAtOf.set(detail, limitsAt);
      return detail;
    });

    // Merge quota windows: for each window key, select the best window
    // Policy: active > stale > reset_elapsed, then latest updatedAt, then source priority
    const windowRank = (status: WindowStatus): number =>
      status === 'active' ? 3 : status === 'stale' ? 2 : 1;

    const chosenWindowsByKey = new Map<
      string,
      { evaluated: EvaluatedUsageWindow; updatedAt: number; priority: number }
    >();

    for (const detail of sourceDetails) {
      const priority = SOURCE_WINDOW_PRIORITY[detail.sourceType] ?? 0;
      for (const win of detail.windows) {
        const prev = chosenWindowsByKey.get(win.key);
        if (!prev) {
          chosenWindowsByKey.set(win.key, {
            evaluated: win,
            updatedAt: limitsAtOf.get(detail)!,
            priority,
          });
          continue;
        }
        const currRank = windowRank(win.windowStatus);
        const prevRank = windowRank(prev.evaluated.windowStatus);
        const isBetter =
          currRank > prevRank ||
          (currRank === prevRank && limitsAtOf.get(detail)! > prev.updatedAt) ||
          (currRank === prevRank && limitsAtOf.get(detail)! === prev.updatedAt && priority > prev.priority);
        if (isBetter) {
          chosenWindowsByKey.set(win.key, {
            evaluated: win,
            updatedAt: limitsAtOf.get(detail)!,
            priority,
          });
        }
      }
    }

    const mergedWindows = [...chosenWindowsByKey.values()].map((entry) => entry.evaluated).sort(compareLimits(group));

    // Merge tokens across sources respecting multi-device deduplication policy:
    // - Additive sources (cli, orca_plugin): include every device's tokens
    // - Non-additive sources (api_key, extension, mobile_webview): keep only freshest device per (providerId, sourceType)
    const tokenSetsToMerge: TokenUsageSummary[][] = [];
    const seenNonAdditiveTokenChannel = new Set<string>();
    for (const detail of sourceDetails) {
      if (!detail.tokens || detail.tokens.length === 0) continue;
      if (isAdditiveAcrossDevices(detail.sourceType)) {
        tokenSetsToMerge.push(detail.tokens);
      } else {
        const channelKey = `${detail.providerId}::${detail.sourceType}`;
        if (!seenNonAdditiveTokenChannel.has(channelKey)) {
          seenNonAdditiveTokenChannel.add(channelKey);
          tokenSetsToMerge.push(detail.tokens);
        }
      }
    }

    const mergedTokenData =
      tokenSetsToMerge.length > 0 ? mergeTokenSummariesList(tokenSetsToMerge) : null;

    // Pick newest plan label & balance (preferring non-API subscription plan labels over generic 'API')
    // A plan is read with the limits: the newest read (#302), not the newest tokens.
    const byRead = [...sourceDetails].sort((a, b) => limitsAtOf.get(b)! - limitsAtOf.get(a)!);
    const subscriptionPlanSource = byRead.find(
      (s) => s.planLabel && s.sourceType !== 'api_key',
    );
    const anyPlanSource = byRead.find((s) => s.planLabel);
    const newestPlan = subscriptionPlanSource?.planLabel ?? anyPlanSource?.planLabel;
    // A bare `Team` (the phone and Orca cannot tell standard from premium) keeps the kind another
    // source of this account read in the last week (#258); an older reading may predate a change.
    const teamKind =
      newestPlan && /^team$/i.test(newestPlan)
        ? sourceDetails.find((s) => /^team (standard|premium)$/i.test(s.planLabel ?? '') && nowMs - s.updatedAt < TEAM_KIND_FRESH_MS)?.planLabel
        : undefined;
    const planLabel = teamKind ?? newestPlan;

    const balanceSource = sourceDetails.find((s) => s.balance !== undefined);
    const balance: BalanceInfo | undefined = balanceSource?.balance;

    const newestSource = sourceDetails[0]!;
    const groupUpdatedAt = newestSource.updatedAt;
    const groupFreshness = computeFreshness(groupUpdatedAt, nowMs, staleThresholdMs);
    const primaryWindow = selectPrimaryWindow(mergedWindows, {
      snapshotUpdatedAt: groupUpdatedAt,
      nowMs,
      staleThresholdMs,
    });

    // The source whose limits were read last (sources are newest first by their snapshot).
    const limitsSource = sourceDetails
      .filter((s) => s.windows.length > 0)
      .reduce<ProviderSourceDetail | undefined>((best, s) => (!best || limitsAtOf.get(s)! > limitsAtOf.get(best)! ? s : best), undefined);
    const limitsAt = limitsSource ? limitsAtOf.get(limitsSource)! : 0;
    const primarySource = limitsSource ?? newestSource;

    const cardWindowStatus: WindowStatus | null = primaryWindow
      ? primaryWindow.windowStatus
      : groupFreshness.isStale
        ? 'stale'
        : null;

    const finalTokens = mergedTokenData
      ? hideCost
        ? redactCostFromSummaries(mergedTokenData.summaries)
        : mergedTokenData.summaries
      : undefined;

    const finalCostBreakdown =
      mergedTokenData && !hideCost ? mergedTokenData.costBreakdown : undefined;

    providers.push({
      providerId: group,
      providerGroup: group,
      ...(accountKey ? { accountKey } : {}),
      // A label without a key is the default account renamed from the dashboard.
      ...(accountLabel ? { accountLabel } : {}),
      displayName: chooseMergedDisplayName(group, sortedSources),
      sourceType: primarySource.sourceType,
      ...(planLabel ? { planLabel } : {}),
      windows: mergedWindows,
      ...(finalTokens ? { tokens: finalTokens } : {}),
      ...(finalCostBreakdown ? { costBreakdown: finalCostBreakdown } : {}),
      ...(balance ? { balance } : {}),
      updatedAt: groupUpdatedAt,
      isStale: groupFreshness.isStale,
      ageMs: groupFreshness.ageMs,
      windowStatus: cardWindowStatus,
      primaryWindow,
      sources: sourceDetails,
      // Tokens can keep a card fresh while its limits stopped: say since when, and whether the device went quiet or only that source.
      ...(options.limitsStopped && limitsSource && computeFreshness(limitsAt, nowMs, staleThresholdMs).isStale
        ? {
            limitsStopped: {
              since: limitsAt,
              sourceType: limitsSource.sourceType,
              deviceQuiet: nowMs - (deviceSeenAt.get(limitsSource.deviceId) ?? 0) >= staleThresholdMs,
            },
          }
        : {}),
    });
  }

  // Deterministic card ordering: claude, chatgpt, antigravity, gemini, grok, then alphabetical
  providers.sort((a, b) => {
    const ia = PROVIDER_GROUP_ORDER.indexOf(a.providerGroup);
    const ib = PROVIDER_GROUP_ORDER.indexOf(b.providerGroup);
    if (ia !== ib) {
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
    }
    // Accounts of one service in alias order: keys can be hashes that mean nothing to a person.
    return (
      a.providerGroup.localeCompare(b.providerGroup) ||
      (a.accountLabel ?? a.accountKey ?? '').localeCompare(b.accountLabel ?? b.accountKey ?? '', 'ko') ||
      (a.accountKey ?? '').localeCompare(b.accountKey ?? '')
    );
  });

  const staleCount = providers.filter((p) => p.isStale).length;
  const resetElapsedCount = providers.filter((p) => p.windowStatus === 'reset_elapsed').length;
  const activeCount = providers.length - staleCount;

  // Global totals across merged provider cards
  const globalPeriodAcc = new Map<
    TokenUsagePeriod,
    {
      inputTokens: number;
      outputTokens: number;
      cacheTokens: number;
      totalTokens: number;
      billedUsd: number;
      apiEquivalentUsd: number;
      hasCost: boolean;
    }
  >();

  for (const period of TOKEN_PERIODS) {
    globalPeriodAcc.set(period, {
      inputTokens: 0,
      outputTokens: 0,
      cacheTokens: 0,
      totalTokens: 0,
      billedUsd: 0,
      apiEquivalentUsd: 0,
      hasCost: false,
    });
  }

  for (const provider of providers) {
    for (const t of provider.tokens ?? []) {
      const acc = globalPeriodAcc.get(t.period);
      if (!acc) continue;
      acc.inputTokens += t.inputTokens;
      acc.outputTokens += t.outputTokens;
      acc.cacheTokens += t.cacheTokens ?? 0;
      acc.totalTokens += t.totalTokens;
    }
    if (!hideCost) {
      if (provider.costBreakdown) {
        for (const cb of provider.costBreakdown) {
          const acc = globalPeriodAcc.get(cb.period);
          if (!acc) continue;
          if (cb.billedUsd > 0 || cb.apiEquivalentUsd > 0) {
            acc.billedUsd += cb.billedUsd;
            acc.apiEquivalentUsd += cb.apiEquivalentUsd;
            acc.hasCost = true;
          }
        }
      } else {
        for (const t of provider.tokens ?? []) {
          const acc = globalPeriodAcc.get(t.period);
          if (!acc || t.estimatedCostUsd === null) continue;
          if (t.costBasis === 'billed') {
            acc.billedUsd += t.estimatedCostUsd;
          } else {
            acc.apiEquivalentUsd += t.estimatedCostUsd;
          }
          acc.hasCost = true;
        }
      }
    }
  }

  const tokensByPeriod: TokenUsageSummary[] = TOKEN_PERIODS.map((period) => {
    const acc = globalPeriodAcc.get(period)!;
    const costSum = acc.billedUsd + acc.apiEquivalentUsd;
    const costBasis: CostBasis =
      acc.billedUsd > 0 && acc.apiEquivalentUsd === 0 ? 'billed' : 'api_equivalent';
    const summary: TokenUsageSummary = {
      period,
      inputTokens: acc.inputTokens,
      outputTokens: acc.outputTokens,
      totalTokens: acc.totalTokens,
      estimatedCostUsd: !hideCost && acc.hasCost ? Number(costSum.toFixed(4)) : null,
      costBasis,
    };
    if (acc.cacheTokens > 0) {
      summary.cacheTokens = acc.cacheTokens;
    }
    return summary;
  });

  const costByPeriod: PeriodCostBreakdown[] = TOKEN_PERIODS.map((period) => {
    const acc = globalPeriodAcc.get(period)!;
    return {
      period,
      billedUsd: hideCost ? 0 : Number(acc.billedUsd.toFixed(4)),
      apiEquivalentUsd: hideCost ? 0 : Number(acc.apiEquivalentUsd.toFixed(4)),
    };
  });

  const dailyHistory = buildDailyHistory(filteredBuckets, {
    nowMs,
    days: historyDays,
    timezone: options.timezone,
    tzOffsetMinutes: tzCtx.tzOffsetMinutes,
    hideCost,
    costByGroup: options.costByGroup,
  });

  // How far the token counts reach: the last word from a device that sends them.
  const zone = options.timezone && isValidTimeZone(options.timezone) ? options.timezone : undefined;
  const tokensSeenAt = options.diary
    ? Math.max(0, ...records.filter((r) => r.snapshot.tokens?.length).map((r) => deviceSeenAt.get(r.deviceId)!))
    : 0;
  const diary = tokensSeenAt
    ? pickDiary(countedOnce(filteredBuckets), {
        at: Math.min(nowMs, tokensSeenAt),
        todayStartMs: tzCtx.todayStartMs,
        todayTokens: globalPeriodAcc.get('today')!.totalTokens,
        offsetAt: (ms) => (zone ? getTimezoneOffsetMinutesAt(ms, zone) : tzCtx.tzOffsetMinutes),
      })
    : undefined;

  return {
    schemaVersion: '1.1',
    generatedAt: Math.round(nowMs),
    staleThresholdMs,
    timezone: tzCtx.timezone,
    tzOffsetMinutes: tzCtx.tzOffsetMinutes,
    todayStartMs: tzCtx.todayStartMs,
    totals: {
      providerCount: providers.length,
      activeCount,
      staleCount,
      resetElapsedCount,
      tokensByPeriod,
      costByPeriod,
    },
    providers,
    dailyHistory,
    ...(diary ? { diary } : {}),
  };
}

/**
 * The two limits every quota card shows side by side, always in this order, so cards compare:
 * the 5-hour session and the week (the month for plans that have no weekly limit). A service
 * that has not opened a window yet gets `null` there, shown as a dash rather than a made-up 0%.
 */
export function quotaColumns(
  view: Pick<WidgetProviderView, 'windows'>,
): [EvaluatedUsageWindow | null, EvaluatedUsageWindow | null] {
  const find = (key: string) => view.windows.find((w) => w.key === key) ?? null;
  // A service whose rolling window is not five hours (Grok's 2 hours) reports `session_<n>h`.
  const session = find('session_5h') ?? view.windows.find((w) => SESSION_KEY.test(w.key)) ?? null;
  return [session, find('weekly_7d') ?? find('monthly_30d')];
}

/**
 * The per-model limits a card has room for (`Fable 7d`, `Astra 5h`, whatever ships next): every
 * window besides the 5 hours and the week (month), the `max` with the least left kept in the order
 * received, each with its on-screen name (`Fable`), and how many did not fit.
 */
export function cardModelLimits(
  view: Pick<WidgetProviderView, 'windows'>,
  max = 4,
): { kept: Array<{ win: EvaluatedUsageWindow; name: string }>; more: number } {
  const standard = quotaColumns(view).map((w) => w?.key);
  const extras = view.windows.filter((w) => !standard.includes(w.key));
  // Every label of the account, as the app's bars name them: `Gemini 5h` beside a `Gemini 7d` in the week's slot (#282).
  const labels = view.windows.map((w) => w.label);
  const keep = new Set([...extras].sort((a, b) => a.remainingPercent - b.remainingPercent).slice(0, max).map((w) => w.key));
  const kept = extras.filter((w) => keep.has(w.key)).map((win) => ({ win, name: modelLimitName(win.label, labels) }));
  return { kept, more: extras.length - kept.length };
}

/** Which limit a quota card or widget row speaks for. Every card follows the same one. */
export type QuotaBasis = 'session' | 'week';

/**
 * The one window a card shows for `basis`: the 5-hour session, or the week (the month on plans
 * without a weekly limit). `null` when that window has not opened yet: cards then show a dash
 * instead of borrowing another window, which is what made cards incomparable.
 */
export function quotaWindow(
  view: Pick<WidgetProviderView, 'windows'>,
  basis: QuotaBasis = 'session',
): EvaluatedUsageWindow | null {
  const [session, week] = quotaColumns(view);
  return basis === 'session' ? session : week;
}

/**
 * Plans that have no 5-hour limit at all: Claude Max 20x (collectors before build 2 called it
 * "Ultra", and stored snapshots still say so); Pro and Max keep theirs. An account that is not
 * verified yet still reports a 5-hour window, and a reported window always wins over this list.
 * Grok: its weekly pool (#271) comes without the 2-hour windows, so a missing one is no limit either.
 */
export function planHasNoSessionLimit(view: Pick<WidgetProviderView, 'providerGroup' | 'planLabel'>): boolean {
  return view.providerGroup === 'grok' || (view.providerGroup === 'claude' && /^(ultra|max 20x)$/i.test(view.planLabel ?? ''));
}

/**
 * Grok without its weekly pool (an app before #271, or an account with only the 2-hour windows):
 * the week basis is no limit, never 0%.
 */
export function planHasNoWeekLimit(view: Pick<WidgetProviderView, 'providerGroup'>): boolean {
  return view.providerGroup === 'grok';
}

/**
 * ChatGPT hands every limit the account has in each reading, an unused one too (Codex, chatgpt.com
 * and Orca alike): a Plus account always comes with both. One whose reading holds the week alone
 * (Pro, #288) has no 5-hour limit.
 */
function readsWeekAlone(view: Pick<WidgetProviderView, 'windows' | 'providerGroup'>): boolean {
  return view.providerGroup === 'chatgpt' && quotaWindow(view, 'week') !== null;
}

/**
 * Whether a limit read as not started speaks for now: only while the card's limits keep coming.
 * Once they stop (#257), its 0% is as old as the windows beside it and is drawn grey like them.
 */
export function limitsFresh(view: Pick<WidgetProviderView, 'windows' | 'limitsStopped'>): boolean {
  return !view.limitsStopped && !view.windows.some((w) => w.windowStatus === 'stale');
}

/** What a card shows for one limit: a reading, a window that has not started (0%), or no such limit. */
export type QuotaReading =
  | { kind: 'window'; win: EvaluatedUsageWindow }
  | { kind: 'not_started' }
  | { kind: 'no_limit' };

/**
 * The data decides first; the plan only explains a missing window. Missing on a plan that has
 * the limit means nothing is open yet, which is a true 0%. Missing on a plan without it means
 * there is no limit, which must never be shown as 0%.
 */
export function readQuota(
  view: Pick<WidgetProviderView, 'windows' | 'providerGroup' | 'planLabel'>,
  basis: QuotaBasis = 'session',
): QuotaReading {
  const win = quotaWindow(view, basis);
  if (win) return { kind: 'window', win };
  const none = basis === 'session' ? planHasNoSessionLimit(view) || readsWeekAlone(view) : planHasNoWeekLimit(view);
  return none ? { kind: 'no_limit' } : { kind: 'not_started' };
}

/** The used share at which the limit a card does not follow is said under its name (#290): the alert record's 85%. */
export const OTHER_LIMIT_NEAR_PERCENT = 85;

/**
 * The other limit of a card, when it is the one about to stop the account (#290): 85% used or more, or
 * used up, and not past its reset. The card's ring and number keep the viewer's basis; this only adds a
 * line under the name (`주간 99% · 12월 7일 리셋`). A plan without the basis limit already names the
 * other on that line, so then nothing.
 */
export function otherLimitNear(
  view: Pick<WidgetProviderView, 'windows' | 'providerGroup' | 'planLabel'>,
  basis: QuotaBasis,
): EvaluatedUsageWindow | null {
  if (readQuota(view, basis).kind === 'no_limit') return null;
  const other = quotaWindow(view, basis === 'session' ? 'week' : 'session');
  return other && other.windowStatus !== 'reset_elapsed' && other.usedPercent >= OTHER_LIMIT_NEAR_PERCENT ? other : null;
}

/**
 * What can be told of why a card's limits stopped (#257), for the screens' one sentence: the source
 * alone stopped (Orca no longer gives them, the PC or the phone cannot read them, the browser does
 * not send them), or the device that sent them sent nothing at all since.
 */
export type LimitsStopReason = 'orca' | 'pc' | 'browser' | 'phone' | 'pc_quiet' | 'browser_quiet' | 'phone_quiet' | 'other';

export function limitsStopReason(stop: NonNullable<WidgetProviderView['limitsStopped']>): LimitsStopReason {
  const where = { cli: 'pc', orca_plugin: 'pc', extension: 'browser', mobile_webview: 'phone', api_key: null }[stop.sourceType];
  if (!where) return 'other';
  if (stop.deviceQuiet) return `${where}_quiet` as LimitsStopReason;
  return stop.sourceType === 'orca_plugin' ? 'orca' : (where as LimitsStopReason);
}

/** Stable identity of a card: its service plus, when it has one, the account. */
export function providerViewKey(view: Pick<WidgetProviderView, 'providerGroup' | 'accountKey'>): string {
  return view.accountKey ? `${view.providerGroup}:${view.accountKey}` : view.providerGroup;
}

/**
 * A card's two bars, the app's and the web's (#333, #338): the 5 hours then the week, whatever the basis,
 * so neither needs a switch to be seen. A limit the plan lacks is left out (Claude Max 20x, ChatGPT Pro
 * and Grok keep one bar); one not started yet has no window, never the other's. Only the 5 hours take
 * `GET /v1/live-activity/soon`'s runout (#337): the week's forecasts were mostly false alarms.
 */
export function cardLimits(
  view: Pick<WidgetProviderView, 'windows' | 'providerGroup' | 'planLabel' | 'accountKey'>,
  now: number,
  soon: readonly RunoutWindow[] = [],
): Array<{ basis: QuotaBasis; win: EvaluatedUsageWindow | null; runoutAt: number | null }> {
  return (['session', 'week'] as const).flatMap((basis) => {
    const reading = readQuota(view, basis);
    if (reading.kind === 'no_limit') return [];
    const win = reading.kind === 'window' ? reading.win : null;
    return [{ basis, win, runoutAt: win && basis === 'session' ? runoutAt(soon, providerViewKey(view), win, now) : null }];
  });
}

/**
 * One alert per limit (docs/design/push 5장): the server's push uses it as its collapse id (iOS)
 * and tag (Android) and the phone as its reset alert's id, so each new alert takes the last one's
 * place. A short hash, since APNs allows 64 bytes and account keys can be long.
 */
export function limitAlertId(viewKey: string, windowKey: string): string {
  let h = 0x811c9dc5;
  for (const ch of `${viewKey}\n${windowKey}`) h = Math.imul(h ^ ch.codePointAt(0)!, 0x01000193) >>> 0;
  return `limit-${h.toString(16).padStart(8, '0')}`;
}

/**
 * The account alias to show beside the brand name. A lone account needs no label; it appears
 * only when the same service is on screen more than once.
 */
/** The dashboard's service order; services it does not name follow, alphabetically. */
export const PROVIDER_GROUP_ORDER: readonly string[] = ['claude', 'chatgpt', 'antigravity', 'gemini', 'grok'];

export function visibleAccountLabel(
  view: WidgetProviderView,
  all: readonly WidgetProviderView[],
): string | undefined {
  return all.filter((v) => v.providerGroup === view.providerGroup).length > 1
    ? view.accountLabel
    : undefined;
}

export interface BuildWidgetSummaryOptions extends TimezoneOptions {
  nowMs?: number;
  staleThresholdMs?: number;
  hideCost?: boolean;
}

/**
 * Convenience wrapper for flat ProviderSnapshot[] arrays (preserves Phase 0 call sites
 * while using the full v1.1 providerGroup merge & windowStatus evaluator).
 */
export function buildWidgetSummary(
  snapshots: ProviderSnapshot[],
  options: BuildWidgetSummaryOptions = {},
): WidgetSummaryResponse {
  const records: StoredDeviceSnapshot[] = snapshots.map((snapshot, idx) => ({
    deviceId: `local-${idx + 1}`,
    snapshot,
  }));
  return buildMergedWidgetSummary(records, options);
}
