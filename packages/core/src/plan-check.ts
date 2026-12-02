/**
 * 내 구독 점검 (docs/design/rank-plan 3장): one verdict per subscribed account from its last four weeks
 * of limit records, in the same words on the web and the phone. The subject is always the limit and
 * the plan, never what the person did (rank-plan 3장 '말').
 */

/** First guesses (rank-plan 7장), all in one place to tune once real records pile up. */
export const PLAN_CHECK_RULES = {
  /** A week is short when its highest weekly use reached this… */
  shortWeekPercent: 95,
  /** …and this many short weeks out of four make the plan short. */
  shortWeeks: 2,
  /** A day hit the 5-hour limit when its highest use reached this; this many such days make the plan short. */
  hitPercent: 100,
  shortSessionDays: 8,
  /** Spare: every week, scaled to the plan below, stays under this. */
  spareUnderPercent: 80,
  /**
   * Before four weeks are in, the last seven days say short at once when the weekly limit reached
   * `hitPercent` on one of them, or the 5-hour limit on this many.
   */
  recentSessionDays: 3,
  /** Days with a record before a 'so far' verdict: seven days hold one whole weekly limit cycle. */
  provisionalDays: 7,
  /** The verdict is final once records go back this many weeks, every one of them has one… */
  weeks: 4,
  /** …and this many days have one: a reading or two a week is a lower bound, too thin to call final. */
  finalDays: 14,
} as const;

export interface PlanTier {
  /** The plan's own name, as the maker writes it. */
  name: string;
  /** The plan label as the collectors and the phone write it (`snapshots.plan_label`). */
  match: RegExp;
  /** Monthly list price in USD; null when the label does not say which of several prices it is. */
  usd: number | null;
  /** The lowest of those prices, said as `월 $100부터`. */
  fromUsd?: number;
  /** Weekly limit as a multiple of the family's base plan; null when the maker does not say. */
  weekly: number | null;
}

/**
 * Each maker's plans, cheapest first. A hand-kept table: names and prices change (rank-plan 7장).
 *
 * - Claude: https://claude.com/pricing, read 2026-12-02. Pro $20, Max $100 (5x Pro every 5 hours and
 *   every week), Ultra $200 (10x Pro every week, no 5-hour limit for verified accounts). The $200 plan
 *   was Max 20x; the collectors still name old logins `Max 20x` (rate_limit_tier max_20x).
 * - ChatGPT: https://chatgpt.com/pricing and https://help.openai.com/en/articles/9793128 (About
 *   ChatGPT Pro tiers), read 2026-12-02. Plus $20; Pro 100, Pro 200 and Pro 500 ($100, $200, $500).
 *   The plan label is only `Pro`, and no page says how many times Plus each limit is.
 * - Google: https://gemini.google/subscriptions, read 2026-12-02. AI Plus $4.99, AI Pro $19.99,
 *   AI Ultra 5x $99.99 and Ultra 20x $199.99 (5x and 20x AI Pro's limits).
 * - xAI (https://grok.com/plans, 2026-12-02: Plus, Premium 4x, Super 15x, Ultra 50x Plus, priced in
 *   won there) is not here: Grok's limits are 2-hour windows, nothing a week of records can judge.
 */
export const PLAN_LADDERS: Record<string, readonly PlanTier[]> = {
  claude: [
    { name: 'Pro', match: /^pro$/i, usd: 20, weekly: 1 },
    { name: 'Max', match: /^max( 5x)?$/i, usd: 100, weekly: 5 },
    { name: 'Ultra', match: /^(ultra|max 20x)$/i, usd: 200, weekly: 10 },
  ],
  chatgpt: [
    { name: 'Plus', match: /^plus$/i, usd: 20, weekly: null },
    { name: 'Pro', match: /^pro$/i, usd: null, fromUsd: 100, weekly: null },
  ],
  google: [
    { name: 'AI Plus', match: /^(google )?(ai )?plus$/i, usd: 4.99, weekly: null },
    { name: 'AI Pro', match: /^(google )?(ai )?pro$/i, usd: 19.99, weekly: 1 },
    { name: 'AI Ultra 5x', match: /^(google )?(ai )?ultra 5x$/i, usd: 99.99, weekly: 5 },
    // shortcut: a plain `Ultra` label is taken for Ultra 20x (the old single Ultra's successor); split it once a collector says which.
    { name: 'AI Ultra 20x', match: /^(google )?(ai )?ultra( 20x)?$/i, usd: 199.99, weekly: 20 },
  ],
};

/** Gemini and Antigravity are one Google subscription. */
export const planFamily = (group: string): string => (group === 'gemini' || group === 'antigravity' ? 'google' : group);

/** The plan in the table for this label, with its neighbours. */
export function planTier(group: string, label: string | undefined): { tier: PlanTier; up?: PlanTier; down?: PlanTier } | null {
  const ladder = PLAN_LADDERS[planFamily(group)];
  const i = label ? (ladder?.findIndex((t) => t.match.test(label.trim())) ?? -1) : -1;
  if (!ladder || i < 0) return null;
  return { tier: ladder[i]!, ...(ladder[i + 1] ? { up: ladder[i + 1] } : {}), ...(i > 0 ? { down: ladder[i - 1] } : {}) };
}

export type PlanVerdict = 'fits' | 'short' | 'spare' | 'early';

/** One day's highest use of a limit (`limit_daily`): `[YYYY-MM-DD, percent]`. */
export type LimitDay = [string, number];

export interface PlanCheckInput {
  group: string;
  planLabel: string | undefined;
  /** The weekly (or, without one, 30-day) limit's highest use per day. */
  weekly: readonly LimitDay[];
  /** The 5-hour limit's highest use per day. */
  session: readonly LimitDay[];
  /** Today, UTC (the days above are UTC days). */
  today: string;
  /** The account's first record of either limit, older than the four weeks too. */
  since?: string | null;
  /** Last month's API-equivalent USD for this account's service, when it is this account's alone. */
  apiUsdLastMonth?: number | null;
  /** The weekly limit's use right now (the live reading), shown while it is too early for a verdict. */
  now?: number | null;
}

export interface PlanCheck {
  /** null: the plan is not in the table (Team, Enterprise, Free, unknown): numbers only. */
  verdict: PlanVerdict | null;
  plan: string | null;
  tier: PlanTier | null;
  up?: PlanTier;
  down?: PlanTier;
  /** The four weeks' highest weekly use, oldest first; null for a week with no record. */
  bars: Array<number | null>;
  peak: number | null;
  shortWeeks: number;
  weeksWithData: number;
  /** null when this plan has no 5-hour record (Ultra has no such limit). */
  hitDays: number | null;
  /** Days the 5-hour record covers so far (today counted): the hit-day line waits for a week of it. */
  sessionSpan: number;
  /** Days in the four weeks with a 5-hour record: what `hitDays` is out of. */
  sessionDays: number;
  /** Days since the first record, today counted. */
  recordDays: number;
  /** Days in the four weeks with a record of either limit: a day without one is unknown, not unused. */
  recordedDays: number;
  /** A verdict from fewer than four full weeks ('so far'); false once final, and for early or none. */
  provisional: boolean;
  /** Why a provisional verdict is short already: the last seven days reached the weekly or the 5-hour limit. */
  signal?: { weekly: true } | { sessionDays: number };
  /** The weekly limit's use right now, when known. */
  now?: number;
  /** The highest use as it would read on the plan below (name multiples), rounded. */
  downPeak?: number;
  /** What the plan below costs less, per month. */
  saveUsd?: number;
  /** Last month's API-equivalent ÷ the price, one decimal. */
  times?: number;
}

const DAY = 86_400_000;
const dayMs = (d: string) => Date.parse(`${d}T00:00:00Z`);

export function checkPlan(input: PlanCheckInput): PlanCheck {
  const R = PLAN_CHECK_RULES;
  const today = dayMs(input.today);
  const from = today - (R.weeks * 7 - 1) * DAY;
  const inWindow = (days: readonly LimitDay[]) => days.filter(([d]) => dayMs(d) >= from && dayMs(d) <= today);
  const weekly = inWindow(input.weekly);
  const session = inWindow(input.session);
  const bars: Array<number | null> = Array.from({ length: R.weeks }, (_, i) => {
    const end = today - (R.weeks - 1 - i) * 7 * DAY;
    const xs = weekly.filter(([d]) => dayMs(d) > end - 7 * DAY && dayMs(d) <= end).map(([, v]) => v);
    return xs.length ? Math.max(...xs) : null;
  });
  const seen = bars.filter((b): b is number => b !== null);
  const peak = seen.length ? Math.max(...seen) : null;
  const shortWeeks = seen.filter((b) => b >= R.shortWeekPercent).length;
  const hitDays = session.length ? session.filter(([, v]) => v >= R.hitPercent).length : null;
  const sessionSpan = session.length ? Math.round((today - Math.min(...session.map(([d]) => dayMs(d)))) / DAY) + 1 : 0;
  // Records older than the four weeks count too: someone recorded for months is not early.
  const firstEver = [...input.weekly, ...input.session, ...(input.since ? [[input.since, 0] as LimitDay] : [])]
    .map(([d]) => dayMs(d))
    .reduce((a, b) => Math.min(a, b), Number.POSITIVE_INFINITY);
  const recordDays = Number.isFinite(firstEver) ? Math.round((today - firstEver) / DAY) + 1 : 0;

  const recordedDays = new Set([...weekly, ...session].map(([d]) => d)).size;
  const final = recordDays >= R.weeks * 7 && seen.length === R.weeks && recordedDays >= R.finalDays;
  // The last seven days, for a short that cannot wait four weeks. Days without a record count for nothing.
  const recent = (days: LimitDay[]) => days.filter(([d]) => dayMs(d) > today - 7 * DAY).map(([, v]) => v);
  const recentSessionDays = recent(session).filter((v) => v >= R.hitPercent).length;
  const signal = recent(weekly).some((v) => v >= R.hitPercent)
    ? ({ weekly: true } as const)
    : recentSessionDays >= R.recentSessionDays
      ? { sessionDays: recentSessionDays }
      : undefined;

  const found = planTier(input.group, input.planLabel);
  const now = input.now ?? null;
  const base = {
    plan: found?.tier.name ?? input.planLabel ?? null,
    tier: found?.tier ?? null,
    bars,
    peak,
    shortWeeks,
    weeksWithData: seen.length,
    hitDays,
    sessionSpan,
    sessionDays: new Set(session.map(([d]) => d)).size,
    recordDays,
    recordedDays,
    provisional: false,
    ...(now !== null ? { now } : {}),
  };
  const price = found?.tier.usd ?? null;
  const times = price && input.apiUsdLastMonth && input.apiUsdLastMonth > 0 ? Math.round((input.apiUsdLastMonth / price) * 10) / 10 : undefined;
  if (!found) return { verdict: null, ...base };
  const { tier, up, down } = found;
  const near = { ...(up ? { up } : {}), ...(down ? { down } : {}), provisional: !final };
  // Bars and hit days only count days with a record, so they are lower bounds: short on them is safe early.
  if (shortWeeks >= R.shortWeeks || (hitDays ?? 0) >= R.shortSessionDays) return { verdict: 'short', ...base, ...near };
  if (!final && signal) return { verdict: 'short', ...base, ...near, signal };
  // No guess from this week's pace: two days of use say little about the weekend, and a wrong short
  // would point at a dearer plan. Until seven days are in, the number now and nothing more.
  if (!final && recordedDays < R.provisionalDays) return { verdict: 'early', ...base, ...near, provisional: false };
  // Name multiples: tighter than measured, so a wrong answer says "go down" less often (rank-plan 3장).
  if (down && tier.weekly && down.weekly && peak !== null && !hitDays) {
    const downPeak = Math.round((peak * tier.weekly) / down.weekly);
    if (seen.every((b) => (b * tier.weekly!) / down.weekly! < R.spareUnderPercent)) {
      const saveUsd = tier.usd !== null && down.usd !== null ? Math.round((tier.usd - down.usd) * 100) / 100 : undefined;
      return { verdict: 'spare', ...base, ...near, downPeak, ...(saveUsd ? { saveUsd } : {}) };
    }
  }
  return { verdict: 'fits', ...base, ...near, ...(times ? { times } : {}) };
}

// ───────────────────────── words

const usd = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;

export interface PlanCheckWords {
  /** The verdict in one sentence; null when there is none (numbers only). */
  title: string | null;
  sub: string;
  /** The plan's price, `월 $100`; null when unknown. */
  price: string | null;
  rows: Array<[string, string]>;
  /** Under the rows, quieter: an early verdict says when it becomes final. */
  note: string | null;
}

/**
 * The card's words (docs/copy/plan-and-team-ko-en.md, the admin's choices of item 102). Verdicts call
 * the plan `지금 요금제` (`your plan`): plan names stay in the card's head only, since few people know
 * which of Pro and Max is which. An early verdict ends in `~아 보여요` (`So far, … looks like`).
 */
export function planCheckWords(c: PlanCheck, lang: 'ko' | 'en'): PlanCheckWords {
  const ko = lang === 'ko';
  const R = PLAN_CHECK_RULES;
  const monthly = (t: PlanTier) =>
    t.usd !== null ? (ko ? `월 ${usd(t.usd)}` : `${usd(t.usd)}/mo`) : t.fromUsd ? (ko ? `월 ${usd(t.fromUsd)}부터` : `from ${usd(t.fromUsd)}/mo`) : '';
  const price = c.tier && c.tier.usd !== null ? monthly(c.tier) : null;
  const peak = c.peak === null ? null : Math.round(c.peak);
  const peakLine = (spare: boolean) =>
    peak === null
      ? ko
        ? '아직 주간 한도 기록이 없어요'
        : 'No weekly limit data yet'
      : c.provisional
        ? ko
          ? `${c.recordedDays}일 동안 주간 한도를 ${peak}%까지 썼어요`
          : `Up to ${peak}% of your weekly limit in ${c.recordedDays} days`
        : ko
          ? `가장 많이 쓴 주${spare ? '에도' : '에'} 주간 한도 ${peak}%`
          : `Busiest week: ${peak}% of your weekly limit`;
  // `없어요` over a few days of records would read as weeks without one.
  const hitRow: Array<[string, string]> =
    c.hitDays === null || c.sessionSpan < R.provisionalDays
      ? []
      : [[ko ? '5시간 한도를 다 쓴 날' : 'Days you hit the 5-hour limit', c.hitDays === 0 ? (ko ? '없어요' : 'None') : ko ? `${c.sessionDays}일 중 ${c.hitDays}일` : `${c.hitDays} of ${c.sessionDays}`]];
  const verdict = (final: [string, string], early: [string, string]) => (c.provisional ? early : final)[ko ? 0 : 1];
  const note = c.provisional ? (ko ? '먼저 본 결과예요. 4주가 차면 확실해져요.' : 'Early estimate. Final after 4 weeks of data.') : null;
  switch (c.verdict) {
    case 'early': {
      const left = R.provisionalDays - c.recordedDays;
      return {
        title: c.now !== undefined ? (ko ? `주간 한도를 지금 ${Math.round(c.now)}% 썼어요` : `${Math.round(c.now)}% of your weekly limit used`) : ko ? '아직 일러요' : 'Too early to tell',
        sub:
          c.recordedDays === 0
            ? ko
              ? `아직 한도 기록이 없어요. ${R.provisionalDays}일 치가 모이면 먼저 알려 드릴게요.`
              : `No limit data yet. First estimate after ${R.provisionalDays} days of data.`
            : ko
              ? `기록이 ${c.recordedDays}일 치 모였어요. ${left}일 치가 더 모이면 먼저 알려 드릴게요.`
              : `${c.recordedDays} day${c.recordedDays === 1 ? '' : 's'} of data so far. First estimate after ${left} more.`,
        price,
        rows: [],
        note: null,
      };
    }
    case 'short': {
      const byWeeks = c.shortWeeks >= R.shortWeeks;
      // Short on 5-hour days alone: the days are the reason, said once in the line and not again below.
      const bySession = !byWeeks && !c.signal && c.hitDays !== null;
      return {
        title: verdict(['지금 요금제로는 모자라요', 'Your plan isn’t enough'], ['지금 요금제로는 모자라 보여요', 'So far, your plan doesn’t look like enough']),
        sub: byWeeks
          ? ko
            ? `${c.weeksWithData}주 중 ${c.shortWeeks}주, 주간 한도를 거의 다 썼어요`
            : `Near your weekly limit in ${c.shortWeeks} of ${c.weeksWithData} weeks`
          : c.signal && 'weekly' in c.signal
            ? ko
              ? '지난 7일 사이에 주간 한도를 다 썼어요'
              : 'Hit your weekly limit in the last 7 days'
            : c.signal
              ? ko
                ? `지난 7일 중 ${c.signal.sessionDays}일, 5시간 한도를 다 썼어요`
                : `Hit your 5-hour limit on ${c.signal.sessionDays} of the last 7 days`
              : ko
                ? `${c.sessionDays}일 중 ${c.hitDays}일, 5시간 한도를 다 썼어요`
                : `Hit your 5-hour limit on ${c.hitDays} of ${c.sessionDays} days`,
        price,
        rows: [...(bySession ? [] : hitRow), ...(c.up ? [[ko ? '한 단계 위 요금제' : 'One plan up', monthly(c.up)] as [string, string]] : [])],
        note,
      };
    }
    case 'spare':
      return {
        title: verdict(['지금 요금제가 넉넉해요', 'Your plan is more than you need'], ['지금 요금제가 넉넉해 보여요', 'So far, your plan looks like more than you need']),
        sub: peakLine(true),
        price,
        rows: [
          ...(c.downPeak !== undefined ? [[ko ? '한 단계 아래 요금제였다면' : 'Same week, one plan down', ko ? `주간 한도 ${c.downPeak}%` : `${c.downPeak}% of weekly limit`] as [string, string]] : []),
          ...(c.saveUsd ? [[ko ? '한 단계 내리면' : 'One plan down saves', ko ? `월 ${usd(c.saveUsd)} 덜 내요` : `${usd(c.saveUsd)}/mo`] as [string, string]] : []),
        ],
        note,
      };
    case 'fits':
      return {
        title: verdict(['지금 요금제가 딱 맞아요', 'Your plan is the right fit'], ['지금 요금제가 딱 맞아 보여요', 'So far, your plan looks like the right fit']),
        sub: peakLine(false),
        price,
        rows: [...hitRow, ...(c.times ? [[ko ? '지난달, API 요금으로 치면' : 'Last month at API rates', ko ? `구독료의 ${c.times}배` : `${c.times}× your plan price`] as [string, string]] : [])],
        note,
      };
    default:
      return { title: null, sub: peakLine(false), price, rows: hitRow, note: null };
  }
}

// ───────────────────────── accounts

/** What `GET /v1/plan-check` answers. */
export interface PlanCheckResponse {
  today: string;
  limits: Array<{ group: string; accountKey: string; weekly: LimitDay[]; session: LimitDay[]; since: string | null }>;
  /** Last month's (UTC) API-equivalent USD per service. */
  apiUsdByGroup: Record<string, number>;
}

export interface PlanCheckAccount {
  group: string;
  accountKey: string;
  displayName: string;
  /** The account's own name (개인, 회사) when it has one. */
  accountLabel?: string;
  planLabel: string;
  check: PlanCheck;
}

/**
 * One check per subscribed account (a plan label that is not an API key), most constrained first.
 * The `구독료의 몇 배` line only when the service has one subscribed account: tokens are not split by
 * account.
 */
export function planChecks(
  providers: ReadonlyArray<{
    providerGroup: string;
    accountKey?: string | undefined;
    accountLabel?: string | undefined;
    displayName: string;
    planLabel?: string | undefined;
    updatedAt?: number;
    windows?: ReadonlyArray<{ key: string; usedPercent: number; windowStatus?: string }>;
  }>,
  answer: PlanCheckResponse,
): PlanCheckAccount[] {
  const accounts = new Map<string, Omit<PlanCheckAccount, 'check'>>();
  for (const p of providers) {
    if (!p.planLabel || /^(api|vertex)/i.test(p.planLabel)) continue;
    const accountKey = p.accountKey ?? 'default';
    accounts.set(`${p.providerGroup}\n${accountKey}`, {
      group: p.providerGroup,
      accountKey,
      displayName: p.displayName,
      ...(p.accountLabel ? { accountLabel: p.accountLabel } : {}),
      planLabel: p.planLabel,
    });
  }
  // The weekly limit now, from the freshest card of each account whose week has not reset since. An
  // old reading of this week still counts (the dashboard shows it too); one from before the reset does not.
  const nowByAccount = new Map<string, { at: number; used: number }>();
  for (const p of providers) {
    const w = p.windows?.find((x) => x.key === 'weekly_7d' && x.windowStatus !== 'reset_elapsed');
    const key = `${p.providerGroup}\n${p.accountKey ?? 'default'}`;
    if (w && (p.updatedAt ?? 0) >= (nowByAccount.get(key)?.at ?? -1)) nowByAccount.set(key, { at: p.updatedAt ?? 0, used: w.usedPercent });
  }
  const perGroup = new Map<string, number>();
  for (const a of accounts.values()) perGroup.set(a.group, (perGroup.get(a.group) ?? 0) + 1);
  const order: Record<string, number> = { short: 0, spare: 1, fits: 2, early: 3 };
  return [...accounts.values()]
    .map((a) => {
      const l = answer.limits.find((x) => x.group === a.group && x.accountKey === a.accountKey);
      const check = checkPlan({
        group: a.group,
        planLabel: a.planLabel,
        weekly: l?.weekly ?? [],
        session: l?.session ?? [],
        today: answer.today,
        since: l?.since ?? null,
        apiUsdLastMonth: perGroup.get(a.group) === 1 ? (answer.apiUsdByGroup[a.group] ?? null) : null,
        now: nowByAccount.get(`${a.group}\n${a.accountKey}`)?.used ?? null,
      });
      return { ...a, check };
    })
    .sort((x, y) => (order[x.check.verdict ?? ''] ?? 4) - (order[y.check.verdict ?? ''] ?? 4));
}
