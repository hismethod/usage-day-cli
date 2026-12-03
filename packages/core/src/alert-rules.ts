import { providerViewKey, visibleAccountLabel } from './aggregation.js';
import type { WidgetProviderView } from './schemas.js';
import { DEFAULT_ACCOUNT_KEY } from './vocabulary.js';
import { safeAlias } from './widget-snapshot.js';

/**
 * Alerts per account and per limit (docs/design/alerts-per-limit.md): each limit says whether its
 * reset alerts, and at which use percents. The app's 알림 screen, the web's alert popover, the
 * phone's reset scheduling and the server's usage pushes all read them through `limitAlert`.
 */
export interface LimitAlert {
  /** 리셋되면 알림 (the phone schedules it; free). */
  reset: boolean;
  /** 사용률 알림, ascending: `[]` off, `[100]` only when used up, or any percents up to five. */
  usage: number[];
}

/**
 * The choices a person made, by account (core `providerViewKey`) and then limit (window key, or `*`
 * for every limit of the account without one of its own). Anything not set follows `AlertDefaults`.
 */
export type LimitAlertRules = Record<string, Record<string, Partial<LimitAlert>>>;

/**
 * The one-for-all settings from before, which every limit starts from: someone who changes nothing
 * gets exactly what they got. `reset` is the old 리셋 알림 switch; the rest the old 사용률 알림 row.
 */
export interface AlertDefaults {
  reset: boolean;
  usageOn: boolean;
  first: number;
  second: number;
  fiveHour: boolean;
  weekly: boolean;
}

export const DEFAULT_ALERT_DEFAULTS: Readonly<AlertDefaults> = { reset: false, usageOn: true, first: 80, second: 95, fiveHour: true, weekly: true };

/** The percents shown as one-tap chips; `+` adds another from `USAGE_PERCENT_CHOICES`. */
export const USAGE_PERCENT_PRESETS: readonly number[] = [80, 95, 100];
export const USAGE_PERCENT_CHOICES: readonly number[] = [50, 55, 60, 65, 70, 75, 80, 85, 90, 95, 99, 100];
export const MAX_USAGE_PERCENTS = 5;
/** Window key standing for every limit of an account that has no rule of its own. */
export const ANY_LIMIT = '*';

/** The account key the server stores (`default` for a service's lone account) as the screens key it. */
export const viewKeyOf = (providerGroup: string, accountKey: string | undefined): string =>
  !accountKey || accountKey === DEFAULT_ACCOUNT_KEY ? providerGroup : `${providerGroup}:${accountKey}`;

/** An hour window (`5시간`): the old `5시간 한도` switch's; weekly, monthly and the rest followed `주간 한도`. */
export function isHourLimit(windowKey: string, label: string): boolean {
  if (/^session_\d{1,2}h$/.test(windowKey)) return true;
  if (windowKey === 'weekly_7d' || windowKey === 'monthly_30d') return false;
  return /^.+ \d{1,2}h$/.test(label);
}

const cleanPercents = (raw: unknown): number[] | undefined =>
  Array.isArray(raw)
    ? [...new Set(raw.filter((n): n is number => Number.isInteger(n) && n >= 1 && n <= 100))].sort((a, b) => a - b).slice(0, MAX_USAGE_PERCENTS)
    : undefined;

/** What one limit alerts: its own rule, else the account's `*`, else the defaults. */
export function limitAlert(rules: LimitAlertRules, defaults: AlertDefaults, viewKey: string, win: { key: string; label: string }): LimitAlert {
  const own = rules[viewKey]?.[win.key];
  const any = rules[viewKey]?.[ANY_LIMIT];
  const kindOn = isHourLimit(win.key, win.label) ? defaults.fiveHour : defaults.weekly;
  return {
    reset: own?.reset ?? any?.reset ?? defaults.reset,
    usage: own?.usage ?? any?.usage ?? (defaults.usageOn && kindOn ? [defaults.first, defaults.second].filter((n) => n > 0).sort((a, b) => a - b) : []),
  };
}

/** Rules as stored or sent: unknown shapes dropped, percents cleaned, at most 100 accounts × 20 limits. */
export function parseLimitAlertRules(raw: unknown): LimitAlertRules {
  const out: LimitAlertRules = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [viewKey, limits] of Object.entries(raw).slice(0, 100)) {
    if (viewKey.length > 160 || !limits || typeof limits !== 'object' || Array.isArray(limits)) continue;
    const kept: Record<string, Partial<LimitAlert>> = {};
    for (const [windowKey, rule] of Object.entries(limits as Record<string, unknown>).slice(0, 20)) {
      if (windowKey.length > 120 || !rule || typeof rule !== 'object') continue;
      const r = rule as { reset?: unknown; usage?: unknown };
      const usage = cleanPercents(r.usage);
      const clean: Partial<LimitAlert> = {
        ...(typeof r.reset === 'boolean' ? { reset: r.reset } : {}),
        ...(usage ? { usage } : {}),
      };
      if (Object.keys(clean).length > 0) kept[windowKey] = clean;
    }
    if (Object.keys(kept).length > 0) out[viewKey] = kept;
  }
  return out;
}

/** One limit changed: the limit now has a rule of its own (taking over what the account's `*` said). */
export function setLimitAlert(rules: LimitAlertRules, viewKey: string, windowKey: string, next: LimitAlert): LimitAlertRules {
  return { ...rules, [viewKey]: { ...rules[viewKey], [windowKey]: { reset: next.reset, usage: [...next.usage].sort((a, b) => a - b) } } };
}

/** The account's switch: off silences all its limits, present and future; on gives them back the defaults. */
export function setAccountAlerts(rules: LimitAlertRules, viewKey: string, on: boolean): LimitAlertRules {
  const { [viewKey]: _gone, ...rest } = rules;
  return on ? rest : { ...rest, [viewKey]: { [ANY_LIMIT]: { reset: false, usage: [] } } };
}

/** Only limits used at least this far get a reset alert (owner decision 39: 5-hour limits reset many times a day). */
export const RESET_ALERT_MIN_PERCENT = 70;
/** 다 썼을 때만: the one usage alert that is free (admin decision, item 101); other percents need Pro. */
export const FULL_PERCENT = 100;

/** The percents a person's phone is told about: all of them with Pro (or while percents are free), else only 다 썼을 때. */
export const pushedUsage = (usage: readonly number[], percentsAllowed: boolean): number[] =>
  percentsAllowed ? [...usage] : usage.filter((n) => n === FULL_PERCENT);

/** 알릴 리셋: `heavy` (default) only limits used past 70%, `all` any limit used at all. */
export type ResetScope = 'heavy' | 'all';
export const resetCounts = (usedPercent: number, scope: ResetScope) => (scope === 'all' ? usedPercent > 0 : usedPercent >= RESET_ALERT_MIN_PERCENT);

/** One alert the 알림 screen's 이렇게 알려 드려요 shows: the next one a limit with alerts on would send. */
export interface AlertPreview {
  viewKey: string;
  providerGroup: string;
  /** `Claude`, and the alias when the service has two accounts or more. */
  service: string;
  alias?: string;
  window: { key: string; label: string };
  kind: 'reset' | 'usage';
  /** reset: when it comes, or null while the limit is not used enough yet (`resetCounts`). */
  at: number | null;
  /** usage: the next percent it reaches. */
  percent: number | null;
  /** How much of the limit is used now (rounded down). */
  used: number;
}

/**
 * The alerts coming from the current numbers, one per limit with alerts on: resets by time, then the
 * nearest percents, then resets waiting on more use. `first` (the limit just changed) leads, so a change
 * shows at once. Stale accounts and limits not running now are left out, as the phone and server do.
 */
export function previewAlerts(
  views: readonly WidgetProviderView[],
  rules: LimitAlertRules,
  defaults: AlertDefaults,
  opts: { nowMs: number; resetScope: ResetScope; percentsAllowed: boolean; resets: boolean; first?: { viewKey: string; windowKey: string } },
): AlertPreview[] {
  const out: Array<AlertPreview & { rank: number }> = [];
  const quota = views.filter((v) => v.primaryWindow !== null);
  for (const view of quota) {
    if (view.isStale) continue;
    const viewKey = providerViewKey(view);
    const alias = safeAlias(visibleAccountLabel(view, quota));
    for (const win of view.windows) {
      if (win.windowStatus !== 'active') continue;
      const rule = limitAlert(rules, defaults, viewKey, win);
      const base = { viewKey, providerGroup: view.providerGroup, service: view.displayName, ...(alias ? { alias } : {}), window: { key: win.key, label: win.label }, used: Math.floor(win.usedPercent) };
      const lead = opts.first?.viewKey === viewKey && opts.first.windowKey === win.key ? -1e15 : 0;
      const next = pushedUsage(rule.usage, opts.percentsAllowed).find((p) => p > win.usedPercent);
      if (next !== undefined) out.push({ ...base, kind: 'usage', at: null, percent: next, rank: lead + 1e14 + (next - win.usedPercent) });
      if (opts.resets && rule.reset && win.resetsAt !== null && win.resetsAt > opts.nowMs) {
        const counts = resetCounts(win.usedPercent, opts.resetScope);
        out.push({ ...base, kind: 'reset', at: counts ? win.resetsAt : null, percent: null, rank: lead + (counts ? win.resetsAt - opts.nowMs : 2e14) });
      }
    }
  }
  return out.sort((a, b) => a.rank - b.rank).map(({ rank: _rank, ...p }) => p);
}

/** The words of an account's one-line summary (`alertSummary`), from the screen's own language. */
export interface AlertSummaryWords {
  off: string;
  /** What one limit alerts, in the language's own grammar: `리셋되면, 80%, 95% 쓰면`, `reset and limit-reached alerts`. */
  kinds: (alert: { reset: boolean; percents: number[]; full: boolean }) => string;
  /** One limit on: `주간만 리셋되면`. */
  only: (limit: string, kinds: string) => string;
  /** One limit of several: `5시간은 리셋되면`. */
  each: (limit: string, kinds: string) => string;
  mixed: string;
  /** The longest list of `each` that still fits on the row; longer (or 0) says `mixed`. */
  maxEach: number;
}

/**
 * What an account alerts, in words, for its row on the app's 알림 screen and the web popover
 * (docs/design/alerts-v2 5장, copy review on #225): `꺼짐`, the kinds when every limit is the same
 * (`리셋되면, 다 쓰면`), `주간만 리셋되면`, `5시간은 리셋되면, 주간은 다 쓰면`, else `mixed`. `limits` are
 * as the person gets them (after `pushedUsage`); the first letter is capitalised for English.
 */
export function alertSummary(limits: ReadonlyArray<{ name: string; rule: LimitAlert }>, words: AlertSummaryWords): string {
  const parts = (r: LimitAlert) => {
    const percents = [...r.usage].filter((n) => n < FULL_PERCENT).sort((a, b) => a - b);
    return { reset: r.reset, percents, full: r.usage.includes(FULL_PERCENT) };
  };
  const count = (r: LimitAlert) => Number(r.reset) + r.usage.length;
  const on = limits.filter((l) => count(l.rule) > 0);
  const said = on.map((l) => words.kinds(parts(l.rule)));
  const line = (() => {
    if (on.length === 0) return words.off;
    if (on.length === limits.length && said.every((w) => w === said[0])) return said[0]!;
    if (on.length === 1) return words.only(on[0]!.name, said[0]!);
    const each = on.map((l, i) => words.each(l.name, said[i]!)).join(', ');
    return on.every((l) => count(l.rule) === 1) && each.length <= words.maxEach ? each : words.mixed;
  })();
  return `${line.charAt(0).toUpperCase()}${line.slice(1)}`;
}

/** `A`, `A and B`, `A, B, and C`: an English list (Hermes has no Intl.ListFormat). */
export const enList = (items: readonly string[]): string =>
  items.length <= 2 ? items.join(' and ') : `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;

/** `5시간은`, `주간은`, `Pro는`: a word with the Korean topic particle (은 after a final consonant). */
export function koTopic(word: string): string {
  const c = word.charCodeAt(word.length - 1) - 0xac00;
  return `${word}${c >= 0 && c < 11172 && c % 28 !== 0 ? '은' : '는'}`;
}
