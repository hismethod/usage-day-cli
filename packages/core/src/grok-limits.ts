import type { UsageWindow } from './schemas.js';
import { addModelLimit, limitPeriod, modelLimitWindow, resetMs, titleOf } from './model-limits.js';

/**
 * Grok (`POST https://grok.com/rest/rate-limits`, one request per mode): each answer is a rolling
 * window (`windowSizeSeconds`, 7200 = 2 hours) with `remainingQueries` of `totalQueries` (or the
 * `…Tokens` pair). The first `DEFAULT` answer is the card's own limit; every other mode is a
 * per-model bar named after the mode. A mode the account's tier lacks just answers nothing usable.
 */

/** The modes the phone asks for, in order. `modelName` is what grok.com expects beside the kind. */
export const GROK_RATE_LIMIT_PROBES: ReadonlyArray<{ requestKind: string; modelName: string }> = [
  { requestKind: 'DEFAULT', modelName: 'grok-3' },
  { requestKind: 'REASONING', modelName: 'grok-3' },
  { requestKind: 'DEEPSEARCH', modelName: 'grok-3' },
  { requestKind: 'DEFAULT', modelName: 'grok-4' },
  { requestKind: 'DEFAULT', modelName: 'grok-4-heavy' },
];

/** Grok's own words for its modes; any other kind is title-cased as sent. */
const KIND_NAMES: Record<string, string> = { REASONING: 'Thinking', DEEPSEARCH: 'DeepSearch', DEEPERSEARCH: 'DeeperSearch' };

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
const ident = (v: unknown): string | undefined => (typeof v === 'string' && /^[A-Za-z0-9_.-]{1,32}$/.test(v) ? v : undefined);

/** A window length as the card's own limit: the standard keys, or `session_<n>h` for a rolling window under a day. */
function standardKey(seconds: number | undefined): [string, string] | null {
  if (seconds === 604_800) return ['weekly_7d', '7d'];
  if (seconds === 2_592_000) return ['monthly_30d', '30d'];
  if (seconds !== undefined && seconds > 0 && seconds < 86_400 && seconds % 3600 === 0) {
    const h = seconds / 3600;
    return [`session_${h}h`, `${h}h`];
  }
  return null;
}

/** One mode's answer as used % and reset time, or null when it holds no count. */
function reading(raw: unknown, nowMs: number) {
  const l = obj(raw);
  const queries = num(l.totalQueries) !== undefined;
  const total = queries ? num(l.totalQueries) : num(l.totalTokens);
  const remaining = queries ? num(l.remainingQueries) : num(l.remainingTokens);
  if (total === undefined || remaining === undefined || total <= 0) return null;
  const wait = num(l.waitTimeSeconds);
  return {
    usedPercent: Math.min(100, Math.max(0, ((total - Math.min(remaining, total)) / total) * 100)),
    seconds: num(l.windowSizeSeconds),
    // An exact reset when grok.com gives one; else, when spent, the wait until a query frees up.
    resetsAt: resetMs(l.resetTime ?? l.windowResetAt ?? l.resetAt) ?? (wait && wait > 0 ? Math.round(nowMs + wait * 1000) : null),
  };
}

/**
 * `[{ requestKind, modelName, limits }]` as windows: numbers, window lengths, reset times and the
 * mode's short name only. Anything else in an answer is never read.
 */
export function grokRateLimitWindows(raw: unknown, nowMs: number): UsageWindow[] {
  const windows: UsageWindow[] = [];
  let own = false;
  for (const entry of Array.isArray(raw) ? raw.slice(0, 12) : []) {
    const e = obj(entry);
    const r = reading(e.limits, nowMs);
    if (!r) continue;
    const kind = ident(e.requestKind)?.toUpperCase() ?? 'DEFAULT';
    const model = ident(e.modelName);
    const std = kind === 'DEFAULT' && !own ? standardKey(r.seconds) : null;
    if (std) {
      own = true;
      windows.push({ key: std[0], label: std[1], usedPercent: Number(r.usedPercent.toFixed(2)), resetsAt: r.resetsAt });
      continue;
    }
    const name = kind !== 'DEFAULT' ? (KIND_NAMES[kind] ?? titleOf(kind.toLowerCase())) : model ? titleOf(model.replace(/-/g, '_')) : 'Grok';
    addModelLimit(windows, modelLimitWindow(name, limitPeriod(r.seconds), r.usedPercent, r.resetsAt));
  }
  return windows;
}
