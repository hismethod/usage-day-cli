import { isSensitiveDataFree } from './privacy.js';
import type { Diary } from './diary.js';
import type { NumberUnits } from './number-units.js';
import type { ResetStyle } from './reset-time.js';
import { cardLimits, cardModelLimits, providerViewKey, readQuota, visibleAccountLabel } from './aggregation.js';
import {
  ACCOUNT_LABEL_MAX_LENGTH,
  ALL_ACCOUNTS_KEY,
  TOKEN_PERIODS,
  type TokenUsagePeriod,
  type UsageWindow,
  type WidgetProviderView,
  type WidgetSummaryResponse,
} from './schemas.js';

// The home screen widgets' data: built by the app, and by the server for a widget that refreshes on its own
// (`GET /v1/widget/snapshot`), so both draw the same thing.

/**
 * What the app hands the home screen widgets, as one JSON string. iOS keeps it in the App Group's
 * UserDefaults, Android in SharedPreferences; both widgets decode the same shape.
 *
 * Quota and tokens never share a list: the quota widget reads `quotaItems` only, the tokens widget
 * reads `tokenSummary` only. Missing values are left out, never `null` (iOS App Group storage and
 * Swift `Codable` optionals both expect absent keys). Numbers and short labels only: no emails, no
 * account ids, no money.
 */
export const WIDGET_SNAPSHOT_VERSION = 1;
/** App Group UserDefaults key (iOS) and SharedPreferences key (Android, file `aiu_widget`). */
export const WIDGET_SNAPSHOT_KEY = 'aiu.widget.snapshot.v1';
/**
 * The label of the read-only embed token the phone app makes for its widgets (`GET /v1/widget/snapshot`).
 * The web's share links leave it out: it is the widgets' own, not a link anyone shares.
 */
export const WIDGET_TOKEN_LABEL = 'Home screen widgets';
/** The same token made for the Mac and Windows apps: their reads are counted apart from the phone's widgets. */
export const DESKTOP_WIDGET_TOKEN_LABEL = 'Desktop widgets';

export interface WidgetQuotaItem {
  /** `providerViewKey`: the service plus, when there are several, the account. */
  key: string;
  /** Logo group: `claude`, `chatgpt`, `gemini`, `antigravity`, `grok`, anything else draws a dot. */
  brand: string;
  /** One word: Claude, ChatGPT, Gemini, Antigravity, Grok. */
  name: string;
  /** Present only when the same brand appears more than once. Never an email. */
  alias?: string;
  /** Remaining percent of the chosen limit (`basis`), 0-100. Absent when `unlimited`. */
  percent?: number;
  /** The plan has no such limit: the widget closes the ring in titanium and writes `제한 없음`. */
  unlimited?: true;
  /** When the window resets. Absent when the service does not say. */
  resetAtIso?: string;
  /** `5h`, `7d`: names the window when there is no reset time to show. */
  windowLabel: string;
  /**
   * The other limit, remaining percent: the week (the month on plans without one) on the 5-hour
   * basis, the 5-hour session on the week basis. The large widget's second line.
   */
  secondPercent?: number;
  /** `7d`, `30d` or `5h`, beside `secondPercent` (or `secondUnlimited`). */
  secondLabel?: string;
  /** When the other limit (`secondPercent`) resets: the two-bar and detail widgets' second reset time. */
  secondResetAtIso?: string;
  /** The other limit does not exist on this plan (only the 5 hours can): `제한 없음` and a titanium bar. */
  secondUnlimited?: true;
  /**
   * Every limit besides the 5 hours and the week (`Fable 7d`, `Astra 5h`, models that ship later),
   * labelled as the service names them, in the order received, at most 4. `percent` is what is left.
   */
  extra?: WidgetExtraLimit[];
  /**
   * The bars the app's card draws, in its order (core `cardLimits`, then `cardModelLimits`): the 5 hours
   * and the week (month) unless the plan lacks one, then the per-model limits. The same for either basis.
   * Widgets from build 25 draw these when present and fall back to the fields above; older ones ignore it.
   */
  rows?: WidgetLimitRow[];
  /** When this reading was taken (epoch ms); older than `staleThresholdMs` draws grey. */
  updatedAt: number;
}

/** One bar of an account, as the app's card has it. Time words (resets, 리셋 지남) stay the widget's own. */
export interface WidgetLimitRow {
  kind: 'session' | 'week' | 'model';
  /** The limit as the service labels it, read by the widgets' `barLabel`: `5h`, `7d`, `30d`, `Gemini 7d`, `Fable 7d`. */
  label: string;
  /** A model row's name on screen (`Fable`, `Gemini 5h`), drawn in `label`'s place. */
  name?: string;
  /** Remaining percent; absent with `unlimited`. A limit not started yet is 100 with no reset. */
  percent?: number;
  /** A limit the plan does not have, if the app ever sends one: `제한 없음` and a titanium bar. */
  unlimited?: true;
  resetAtIso?: string;
}

export interface WidgetExtraLimit {
  label: string;
  percent: number;
  resetAtIso?: string;
}

/** Android background opacity steps (13.10); absent means 100 (solid). */
export type WidgetBgOpacity = 75 | 50 | 25 | 0;

export interface WidgetTokenProvider {
  key: string;
  brand: string;
  name: string;
  alias?: string;
  todayTokens: number;
  /** For a token widget set to 7일 / 30일; the widgets read a missing one (older snapshots) as 0. */
  tokens7d: number;
  tokens30d: number;
}

/** Desktop buttons for token accounts without a quota card. No extra totals or percentages. */
export type WidgetPanelLink = Pick<WidgetTokenProvider, 'key' | 'brand' | 'name' | 'alias'>;

export interface WidgetTokenSummary {
  todayTokens: number;
  tokens7d: number;
  /** Older snapshots leave it out. */
  tokens30d: number;
  /** Last 7 local days, oldest first, today last. */
  history: Array<{ date: string; total: number }>;
  /** Last 30 local days, the same way, for a token widget set to 30일. Older snapshots leave it out. */
  history30d: Array<{ date: string; total: number }>;
  /** 26 × 7 daily totals ending on the last date in history. As on the dashboard,
   * retained UTC days (older than 35 days) are assigned by UTC noon. */
  history26w?: number[];
  /**
   * Every account among the 8 with the most tokens today, in 7 days or in 30 days, most tokens today
   * first. A token widget lists its own period's (`periodProviders`).
   */
  providers: WidgetTokenProvider[];
  /** When the newest of these token counts was read (epoch ms): the token widgets' 기준 시각. Older snapshots leave it out. */
  updatedAt?: number;
  /** What the 'Today in Words' widget tells of today (diary.ts). Only when asked; absent when no device sends tokens. */
  diary?: Diary;
}

export interface WidgetSnapshotPayload {
  v: typeof WIDGET_SNAPSHOT_VERSION;
  generatedAt: number;
  staleThresholdMs: number;
  /** Which limit the quota items speak for (the app's 보기 setting). Older snapshots: `session`. */
  basis: 'session' | 'week';
  /** Draw what is left or what is used (`100 - percent`). Older snapshots: `left`. */
  numbers: 'left' | 'used';
  quotaItems: WidgetQuotaItem[];
  tokenSummary: WidgetTokenSummary;
  /** Requested by a scrollable desktop panel along with uncapped quotaItems. Absent on older servers. */
  panelLinks?: WidgetPanelLink[];
  /** Android background opacity. Absent: 100 (solid). iOS leaves the background to the system. */
  bgOpacity?: WidgetBgOpacity;
  /** The large quota widget's style. Absent: `bars` (two bars per account). */
  largeStyle?: 'list';
  /** How resets read (the app's 보기 setting): `in` the time left. Absent: `at`, the moment (the default). Each widget can override it. */
  resets?: 'in';
  /** Token counts in 만·억 (`ko`) or K·M·B (`intl`), when picked in the app; absent, the language's default. Each token widget can override it. */
  units?: NumberUnits;
  /**
   * Older snapshots only: one app-wide account for the small and detail widgets. Each placed widget
   * now picks its own in the OS widget settings (Android configure activity, iOS Edit Widget);
   * without a choice it shows the first item.
   */
  singleKey?: string;
  /** Written by the app on sign-out: the widgets read it as no snapshot (앱에서 로그인하세요), not as 계정 없음. */
  signedOut?: true;
}

/**
 * A limit label that ends in its period: `5h`, `7d`, `Gemini 7d`, `Claude and GPT 5h`. Group 1 is
 * the model the service ties the limit to (absent for the account's own), group 2 the period.
 * The same rule as the web's `limitName` (web/src/lib/format.ts) and the widgets' `barLabel`.
 */
export const LABEL_PERIOD = /^(?:(.+) )?(\d{1,2}h|7d|30d)$/;

type Named = Pick<UsageWindow, 'key' | 'label'>;

export const isStandardLimit = (key: string) => /^(session_\d{1,2}h|weekly_7d|monthly_30d)$/.test(key);
const keyPeriod = (key: string) => (key === 'weekly_7d' ? '7d' : key === 'monthly_30d' ? '30d' : key.slice('session_'.length));

/** A 5-hour, weekly or monthly limit's label as the widgets read it (`5h`, `Gemini 7d`), from the key when the label has no period. */
export function standardLabel(win: Named): string {
  return LABEL_PERIOD.test(win.label) ? win.label : keyPeriod(win.key);
}

/** An alias names a role ("개인", "회사"), never a person: anything mail- or secret-shaped is refused. */
export function safeAlias(label: string | undefined): string | undefined {
  const alias = label?.trim();
  if (!alias || alias.length > ACCOUNT_LABEL_MAX_LENGTH || alias.includes('@')) return undefined;
  return isSensitiveDataFree(alias) ? alias : undefined;
}

export const WIDGET_HISTORY_DAYS = 26 * 7;

/** Keep detailed days at the requested length. Both phone and widget get only totals for older days. */
export function withWidgetHistory(summary: WidgetSummaryResponse, days: number): WidgetSummaryResponse {
  return {
    ...summary,
    dailyHistory: summary.dailyHistory.slice(-days),
    history26w: summary.dailyHistory.slice(-WIDGET_HISTORY_DAYS).map((d) => d.totalTokens),
  };
}

export const WIDGET_MAX_ITEMS = 8;

export function periodTokens(view: Pick<WidgetProviderView, 'tokens'>, period: TokenUsagePeriod): number {
  return view.tokens?.find((t) => t.period === period)?.totalTokens ?? 0;
}

/**
 * Whose tokens an account's detail shows when it has none of its own. Claude Code writes every
 * account's logs to one folder with no account in them, so a PC sends its tokens under "All
 * accounts": an account of that service then shows that total, named as such, never a 0 of its own.
 */
export function pooledTokensView(view: WidgetProviderView, providers: readonly WidgetProviderView[]): WidgetProviderView | undefined {
  if (view.tokens?.length || view.accountKey === ALL_ACCOUNTS_KEY) return undefined;
  return providers.find((p) => p.providerGroup === view.providerGroup && p.accountKey === ALL_ACCOUNTS_KEY && p.tokens?.length);
}

/** The quota cards' rule: a card for every service that reports a limit, in server order. */
export function quotaViews(summary: WidgetSummaryResponse): WidgetProviderView[] {
  return summary.providers.filter((p) => p.primaryWindow !== null);
}

/**
 * The services with a card but no limit on it (tokens only), each named once, for the line that
 * says which limits have not come in (#289): `Antigravity`, `Claude, Antigravity`.
 */
export function servicesWithoutLimits(providers: readonly WidgetProviderView[], lang: 'ko' | 'en'): string {
  const names = [...new Set(providers.filter((p) => p.primaryWindow === null).map((p) => p.displayName))];
  return lang === 'en' ? enList(names) : names.join(', ');
}

/** `A`, `A and B`, `A, B, and C`: an English list. The app's Hermes has no Intl.ListFormat (#200). */
export const enList = (items: readonly string[]): string =>
  items.length <= 2 ? items.join(' and ') : `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;

const MAX_EXTRA = 4;

/** The per-model limits there is room for (core `cardModelLimits`): the least left, in the order received, by name. */
export const keptExtras = (view: Pick<WidgetProviderView, 'windows'>, max = MAX_EXTRA) => cardModelLimits(view, max);

/** The card's bars as widget rows: what is left, rounded, and when each resets. */
function cardRows(view: WidgetProviderView, now: number): WidgetLimitRow[] {
  const at = (ms: number | null) => (ms !== null ? { resetAtIso: new Date(ms).toISOString() } : {});
  const limits = cardLimits(view, now).map(({ basis, win }): WidgetLimitRow =>
    win
      ? { kind: basis, label: standardLabel(win), percent: Math.round(win.remainingPercent), ...at(win.resetsAt) }
      : // Not started yet: nothing used and no reset, which the widgets write as 시작 전.
        { kind: basis, label: basis === 'session' ? '5h' : '7d', percent: 100 },
  );
  const models = keptExtras(view).kept.map(({ win, name }): WidgetLimitRow => ({
    kind: 'model',
    label: win.label,
    name,
    percent: Math.round(win.remainingPercent),
    ...at(win.resetsAt),
  }));
  return [...limits, ...models];
}

/** One account's item for the chosen basis; the other limit rides along for the bars and the second line. */
function quotaItem(view: WidgetProviderView, all: readonly WidgetProviderView[], basis: 'session' | 'week', now: number): WidgetQuotaItem {
  const reading = readQuota(view, basis);
  const second = readQuota(view, basis === 'session' ? 'week' : 'session');
  const alias = safeAlias(visibleAccountLabel(view, all));
  const iso = (ms: number | null) => (ms !== null ? new Date(ms).toISOString() : undefined);
  const secondFields =
    second.kind === 'window'
      ? {
          secondPercent: Math.round(second.win.remainingPercent),
          secondLabel: standardLabel(second.win),
          ...(second.win.resetsAt !== null ? { secondResetAtIso: iso(second.win.resetsAt)! } : {}),
        }
      : second.kind === 'no_limit'
        ? { secondUnlimited: true as const, secondLabel: basis === 'session' ? '7d' : '5h' }
        : // Nothing open yet is a true 0% used, as for the main limit.
          { secondPercent: 100, secondLabel: basis === 'session' ? '7d' : '5h' };
  // At most four, the ones with the least left, still in the order received; `Fable` beside `5시간` and `주간`.
  const extra: WidgetExtraLimit[] = keptExtras(view).kept.map(({ win: w, name }) => ({
    label: name,
    percent: Math.round(w.remainingPercent),
    ...(w.resetsAt !== null ? { resetAtIso: iso(w.resetsAt)! } : {}),
  }));
  const base = {
    key: providerViewKey(view),
    brand: view.providerGroup,
    name: view.displayName,
    ...(alias ? { alias } : {}),
    ...secondFields,
    ...(extra.length > 0 ? { extra } : {}),
    rows: cardRows(view, now),
    // The limits' own reading: fresh tokens on the same card must not draw stopped limits as live (#257).
    updatedAt: view.limitsStopped?.since ?? view.updatedAt,
  };
  if (reading.kind === 'no_limit') return { ...base, unlimited: true, windowLabel: basis === 'week' ? '7d' : '5h' };
  // Nothing open yet is a true 0% used.
  if (reading.kind === 'not_started') return { ...base, percent: 100, windowLabel: basis === 'week' ? '7d' : '5h' };
  const { win } = reading;
  return {
    ...base,
    percent: Math.round(win.remainingPercent),
    ...(win.resetsAt !== null ? { resetAtIso: iso(win.resetsAt)! } : {}),
    windowLabel: standardLabel(win),
  };
}

/** The 보기 setting the snapshot follows, and the Android widget look. */
export interface WidgetSnapshotOptions {
  allAccountsLabel?: string;
  panelAccounts?: boolean;
  view?: { basis: 'session' | 'week'; numbers: 'left' | 'used'; resets?: ResetStyle; units?: NumberUnits };
  widget?: { bgOpacity: 100 | WidgetBgOpacity; largeStyle: 'bars' | 'list' };
}

function tokenIdentity(view: WidgetProviderView, shown: WidgetProviderView[], allAccountsLabel?: string) {
  const label = view.accountKey === ALL_ACCOUNTS_KEY ? allAccountsLabel : view.accountLabel;
  const alias = shown.some((p) => p !== view && p.providerGroup === view.providerGroup) ? safeAlias(label) : undefined;
  return { key: providerViewKey(view), brand: view.providerGroup, name: view.displayName, ...(alias ? { alias } : {}) };
}

/** The desktop panel scrolls, so keep accounts past either widget's cutoff. Only skip a shared
 * log when a visible quota sheet actually shows it, as determined before narrowing either list. */
function panelLinkViews(providers: WidgetProviderView[], quota: WidgetProviderView[]) {
  const pooled = new Set(quota.map((p) => pooledTokensView(p, providers)));
  return providers
    .filter((p) => p.primaryWindow === null && !pooled.has(p) && p.tokens?.some((t) => t.totalTokens > 0))
    .sort((a, b) => periodTokens(b, 'today') - periodTokens(a, 'today'));
}

/**
 * Shrinks a summary to what the widgets draw. Quota items carry no token counts and the token
 * summary carries no percentages: the two widgets cannot mix them even by mistake. `view` (the
 * app's 보기 setting) picks the limit each quota item speaks for and whether widgets draw left or used.
 */
export function buildWidgetSnapshot(
  summary: WidgetSummaryResponse,
  options: WidgetSnapshotOptions = {},
): WidgetSnapshotPayload {
  const view = options.view ?? { basis: 'session', numbers: 'used' };
  const widget = options.widget ?? { bgOpacity: 100, largeStyle: 'bars' };
  const quota = quotaViews(summary);
  const withTokens = summary.providers.filter((p) => periodTokens(p, '30d') > 0);

  const all: WidgetTokenProvider[] = withTokens
    .map((view) => ({
      ...tokenIdentity(view, withTokens, options.allAccountsLabel),
      todayTokens: periodTokens(view, 'today'),
      tokens7d: periodTokens(view, '7d'),
      tokens30d: periodTokens(view, '30d'),
    }))
    .sort((a, b) => b.todayTokens - a.todayTokens);
  // The top of every period, so a widget set to 7일 or 30일 lists its own busiest accounts too.
  const keep = new Set(TOKEN_PERIODS.flatMap((period) => periodProviders({ providers: all }, period).slice(0, WIDGET_MAX_ITEMS).map((p) => p.key)));
  const providers = all.filter((p) => keep.has(p.key));

  const links = options.panelAccounts ? panelLinkViews(summary.providers, quota) : undefined;
  const cards = links ? quota : quota.slice(0, WIDGET_MAX_ITEMS);
  const named = links ? [...quota, ...links] : quota;

  const total = (period: TokenUsagePeriod) =>
    summary.totals.tokensByPeriod.find((t) => t.period === period)?.totalTokens ?? 0;

  return {
    v: WIDGET_SNAPSHOT_VERSION,
    generatedAt: summary.generatedAt,
    staleThresholdMs: summary.staleThresholdMs,
    basis: view.basis,
    numbers: view.numbers,
    quotaItems: cards.map((p) => quotaItem(p, named, view.basis, summary.generatedAt)),
    ...(links ? { panelLinks: links.map((p) => tokenIdentity(p, named, options.allAccountsLabel)) } : {}),
    tokenSummary: {
      todayTokens: total('today'),
      tokens7d: total('7d'),
      tokens30d: total('30d'),
      history: summary.dailyHistory.slice(-7).map((d) => ({ date: d.date, total: d.totalTokens })),
      ...(summary.history26w ? { history26w: summary.history26w } : {}),
      history30d: summary.dailyHistory.slice(-30).map((d) => ({ date: d.date, total: d.totalTokens })),
      providers,
      // The newest token reading: the token widgets' 기준 시각.
      ...(withTokens.length > 0 ? { updatedAt: Math.max(...withTokens.map((p) => p.updatedAt)) } : {}),
      ...(summary.diary ? { diary: summary.diary } : {}),
    },
    // Defaults stay absent, so older widgets and new ones read the same thing.
    ...(widget.bgOpacity !== 100 ? { bgOpacity: widget.bgOpacity } : {}),
    ...(widget.largeStyle === 'list' ? { largeStyle: 'list' as const } : {}),
    ...(view.resets === 'in' ? { resets: 'in' as const } : {}),
    ...(view.units ? { units: view.units } : {}),
  };
}

/** One account's tokens over a token widget's period (오늘, 7일, 30일). */
export const providerTokens = (p: WidgetTokenProvider, period: TokenUsagePeriod): number =>
  period === '7d' ? p.tokens7d : period === '30d' ? p.tokens30d : p.todayTokens;

/** The accounts a token widget lists for its period: those with tokens in it, most first. */
export function periodProviders(summary: Pick<WidgetTokenSummary, 'providers'>, period: TokenUsagePeriod): WidgetTokenProvider[] {
  return summary.providers.filter((p) => providerTokens(p, period) > 0).sort((a, b) => providerTokens(b, period) - providerTokens(a, period));
}

