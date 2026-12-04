import type { UsageWindow } from './schemas.js';

/**
 * Limits a service puts on one model or feature (`Fable 7d`, `Astra 5h`, whatever ships next
 * month). Every collector (the extension, the phone, the PC) builds them here, so the same limit
 * gets the same key everywhere and merges onto one row. No model name is written in code: the
 * name is the one the service sends, checked so it can only ever be a short model name.
 */

export type LimitPeriod = '5h' | '7d' | '30d';

/** Per-model limits kept per account; with the standard windows this stays under the schema's 20. */
export const MAX_MODEL_LIMITS = 12;

/** Letters, digits and `._+()-` only: an email (`@`), a URL (`/`, `:`) or markup cannot pass. */
const SAFE_NAME = /^[A-Za-z0-9 ._+()-]{1,32}$/;
/** A UUID fragment or a long hex run is an id, not a model name. */
export const ID_LIKE = /[0-9a-f]{8}-[0-9a-f]{4}|[0-9a-f]{16,}/i;

/** A window length in seconds as a period word; anything else gets none. */
export function limitPeriod(seconds: unknown): LimitPeriod | undefined {
  return seconds === 18_000 ? '5h' : seconds === 604_800 ? '7d' : seconds === 2_592_000 ? '30d' : undefined;
}

/** `weekly_scoped`, `session`, `five_hour`, `monthly` → a period word. */
function periodOfWords(...words: unknown[]): LimitPeriod | undefined {
  const text = words.filter((w) => typeof w === 'string').join(' ').toLowerCase();
  if (/week|seven_day|7d/.test(text)) return '7d';
  if (/month|thirty_day|30d/.test(text)) return '30d';
  if (/session|five_hour|5h/.test(text)) return '5h';
  return undefined;
}

/** `seven_day_oauth_apps` suffix `oauth_apps` → `Oauth Apps`. */
export function titleOf(snake: string): string {
  return snake
    .split('_')
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join(' ');
}

/** Epoch seconds, epoch ms or an ISO time; anything else is no reset time. */
export function resetMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1_000_000_000_000 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === 'string' && value.length >= 10) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/** `Claude and GPT 7d` → `claude_and_gpt_7d`, the part of a per-model limit's key after `model_bucket:`. */
const slugOf = (label: string) => label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

/** `<name> <period>` as a window keyed `model_bucket:<slug>`, or null when the name or number is unusable. */
export function modelLimitWindow(
  name: unknown,
  period: LimitPeriod | undefined,
  usedPercent: unknown,
  resetsAt: number | null,
): UsageWindow | null {
  if (typeof name !== 'string' || typeof usedPercent !== 'number' || !Number.isFinite(usedPercent)) return null;
  const clean = name.trim().replace(/\s+/g, ' ');
  if (!SAFE_NAME.test(clean) || ID_LIKE.test(clean)) return null;
  const label = period ? `${clean} ${period}` : clean;
  const slug = slugOf(label);
  if (!slug) return null;
  return {
    key: `model_bucket:${slug}`,
    label,
    usedPercent: Math.min(100, Math.max(0, Number(usedPercent.toFixed(2)))),
    resetsAt,
  };
}

const PERIOD_SUFFIX = / (5h|7d|30d)$/;
/** The 5 hours (Grok's 2), the week and the month: the limits every card has a column for. */
const STANDARD_KEY = /^(session_\d{1,2}h|weekly_7d|monthly_30d)$/;

/**
 * The model a service ties its 5-hour, weekly or monthly limit to, by the service's own name:
 * Antigravity's `session_5h` labelled `Gemini 5h` is Gemini's limit, not the account's. Undefined
 * for an account-wide limit (`5h`, `7d`) and for per-model buckets, which carry their name already.
 */
export function limitModel(win: Pick<UsageWindow, 'key' | 'label'>): string | undefined {
  if (!STANDARD_KEY.test(win.key)) return undefined;
  return /^(.+) (\d{1,2}h|7d|30d)$/.exec(win.label)?.[1];
}

/** The model any limit is for (`Gemini` for both `Gemini 7d` kinds), none for the account's own 5 hours, week and month. */
function modelOf(win: Pick<UsageWindow, 'key' | 'label'>): string | undefined {
  return STANDARD_KEY.test(win.key) ? limitModel(win) : win.label.replace(PERIOD_SUFFIX, '');
}

/** 0 for the 5 hours (or 2), 1 for the week, 2 for the month, 3 for a limit that names no period. */
function periodPlace(win: Pick<UsageWindow, 'key' | 'label'>): number {
  const period = win.key.startsWith('session_') ? '5h' : win.key === 'weekly_7d' ? '7d' : win.key === 'monthly_30d' ? '30d' : PERIOD_SUFFIX.exec(win.label)?.[1];
  return period === '5h' ? 0 : period === '7d' ? 1 : period === '30d' ? 2 : 3;
}

/**
 * The family of models a service's own company makes. Antigravity and Gemini are Google's, so their
 * Gemini limits come before the other companies' models they carry (`Claude and GPT`); the other
 * services list only their own models, and keep the order received.
 */
const OWN_FAMILY: Readonly<Record<string, string>> = { antigravity: 'Gemini', gemini: 'Gemini' };

/**
 * 0 when a model or limit label is named after the service's own family (`Gemini`, `Gemini 7d`),
 * else 1: the one rule the cards, the bars, the account sheet and the widgets order models by.
 */
export function ownModelRank(group: string, name: string | undefined): number {
  const family = OWN_FAMILY[group];
  return family && name && (name === family || name.startsWith(`${family} `)) ? 0 : 1;
}

/**
 * The one order an account's limits are listed in on every screen (#269): the account's own 5 hours,
 * week and month first, then each model's limits together (5 hours, week, month), the service's own
 * family first (Antigravity's Gemini) and the rest by name. Orca fills Antigravity's 5-hour and
 * weekly slots with whichever model group it likes, so ordering by key mixed the models.
 */
export function compareLimits(group: string) {
  return (a: Pick<UsageWindow, 'key' | 'label'>, b: Pick<UsageWindow, 'key' | 'label'>): number => {
    const [ma, mb] = [modelOf(a), modelOf(b)];
    return (
      Number(ma !== undefined) - Number(mb !== undefined) ||
      ownModelRank(group, ma) - ownModelRank(group, mb) ||
      slugOf(ma ?? '').localeCompare(slugOf(mb ?? '')) ||
      periodPlace(a) - periodPlace(b) ||
      a.key.localeCompare(b.key)
    );
  };
}

/**
 * What a per-model limit is called on screen, beside `5시간` and `주간`: `Fable` for `Fable 7d`.
 * The period stays only when the same account has that name twice (`Astra 5h`, `Astra 7d`).
 */
export function modelLimitName(label: string, labels: readonly string[]): string {
  const base = label.replace(PERIOD_SUFFIX, '');
  if (base === label) return label;
  return labels.filter((l) => l.replace(PERIOD_SUFFIX, '') === base).length > 1 ? label : base;
}

/** Appends `win` unless its key is already there or the account is full. */
export function addModelLimit(windows: UsageWindow[], win: UsageWindow | null): void {
  if (!win || windows.some((w) => w.key === win.key)) return;
  if (windows.filter((w) => w.key.startsWith('model_bucket:')).length >= MAX_MODEL_LIMITS) return;
  windows.push(win);
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

const CLAUDE_BUCKET_KEY = /^(seven_day|five_hour)_([a-z0-9_]{1,32})$|^([a-z0-9_]{1,32})_limit$/;

/**
 * Claude's usage answer (`claude.ai/api/organizations/:id/usage`, `api.anthropic.com/api/oauth/usage`):
 * every `seven_day_<x>` / `five_hour_<x>` / `<x>_limit` bucket and every `limits[]` entry that names
 * a model, whatever its kind. `five_hour` and `seven_day` themselves are the standard windows.
 */
export function claudeModelLimits(raw: unknown): UsageWindow[] {
  const u = obj(raw);
  const windows: UsageWindow[] = [];
  for (const [key, value] of Object.entries(u)) {
    const m = CLAUDE_BUCKET_KEY.exec(key);
    const b = obj(value);
    if (!m || typeof b.utilization !== 'number') continue;
    const name = m[2] ? titleOf(m[2]) : titleOf(m[3]!);
    const period = m[1] === 'seven_day' ? '7d' : m[1] === 'five_hour' ? '5h' : undefined;
    addModelLimit(windows, modelLimitWindow(name, period, b.utilization, resetMs(b.resets_at)));
  }
  for (const entry of Array.isArray(u.limits) ? u.limits : []) {
    const l = obj(entry);
    const model = obj(obj(l.scope).model);
    // An entry that names no model is the session or the week again.
    const name = model.display_name ?? model.name ?? model.label;
    if (typeof name !== 'string') continue;
    const used = typeof l.percent === 'number' ? l.percent : l.utilization;
    addModelLimit(windows, modelLimitWindow(name, periodOfWords(l.kind, l.group, l.window), used, resetMs(l.resets_at)));
  }
  return windows;
}

/**
 * ChatGPT / Codex (`chatgpt.com/backend-api/wham/usage`): each `additional_rate_limits[]` entry,
 * named by its `limit_name` (or its `metered_feature`), with its primary and secondary windows.
 */
export function openAiModelLimits(raw: unknown, nowMs: number): UsageWindow[] {
  const windows: UsageWindow[] = [];
  const extra = obj(raw).additional_rate_limits;
  for (const entry of Array.isArray(extra) ? extra : []) {
    const a = obj(entry);
    const feature = typeof a.metered_feature === 'string' && /^[a-z0-9_]{1,32}$/.test(a.metered_feature) ? titleOf(a.metered_feature) : undefined;
    const named = typeof a.limit_name === 'string' && modelLimitWindow(a.limit_name, undefined, 0, null) ? a.limit_name : feature;
    const rate = obj(a.rate_limit);
    for (const w of [rate.primary_window, rate.secondary_window].map(obj)) {
      const reset =
        resetMs(w.reset_at) ??
        (typeof w.reset_after_seconds === 'number' && Number.isFinite(w.reset_after_seconds)
          ? Math.round(nowMs + Math.max(0, w.reset_after_seconds) * 1000)
          : null);
      addModelLimit(windows, modelLimitWindow(named, limitPeriod(w.limit_window_seconds), w.used_percent, reset));
    }
  }
  return windows;
}
