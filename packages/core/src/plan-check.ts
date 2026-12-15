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
  /** The 5-hour limit as a multiple of the ladder's first plan, where the maker gives it (team plans). */
  session?: number;
  /**
   * A team plan (#258): the team admin picks each member's, so no plan up is named, and a plan with
   * one below says what the 5-hour record would have done there instead of fits or spare (the maker
   * gives no weekly multiple to scale by).
   */
  team?: true;
  /** A team member whose kind was not read: only `short` is said. */
  shortOnly?: true;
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
 *   won there) is not here yet: its weekly usage arrived with #271 and has no week of records behind it.
 *
 * Team plans (`<family>-team`, #258) are priced per member, monthly billing as above:
 * - Claude Team: https://claude.com/pricing and https://support.claude.com/en/articles/9266767, read
 *   2026-12-04. Standard $25 ($20 billed yearly), 1.25x Pro per session; Premium $125 ($100), 6.25x
 *   Pro per session: 5x Standard every 5 hours. Both have a weekly limit; the pricing page's "5x more
 *   usage" names no window, so no weekly multiple is taken from it.
 * - ChatGPT Business (Team until 2025-08-29, still `team` in the services' answers):
 *   https://help.openai.com/en/articles/8542115 and https://openai.com/index/premium-seats-chatgpt-business/,
 *   read 2026-12-04. Standard $25 ($20), Premium $125 ($100): "5x more usage" (no window named) and
 *   no 5-hour limit, so a member with a 5-hour limit is on Standard (planChecks).
 * A bare `Team` is a member whose kind was not read (TEAM_KIND_UNKNOWN): `월 $25부터`.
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
  'claude-team': [
    { name: 'Team Standard', match: /^team standard$/i, usd: 25, weekly: null, session: 1, team: true },
    { name: 'Team Premium', match: /^team premium$/i, usd: 125, weekly: null, session: 5, team: true },
  ],
  'chatgpt-team': [
    { name: 'Business Standard', match: /^(team|business) standard$/i, usd: 25, weekly: null, team: true },
    { name: 'Business Premium', match: /^(team|business) premium$/i, usd: 125, weekly: null, team: true },
  ],
};

const TEAM_KIND_UNKNOWN: Record<string, PlanTier> = {
  claude: { name: 'Team', match: /^team$/i, usd: null, fromUsd: 25, weekly: null, team: true, shortOnly: true },
  chatgpt: { name: 'Business', match: /^(team|business)$/i, usd: null, fromUsd: 25, weekly: null, team: true, shortOnly: true },
};

/** Gemini and Antigravity are one Google subscription. */
export const planFamily = (group: string): string => (group === 'gemini' || group === 'antigravity' ? 'google' : group);

/** The plan in the table for this label, with its neighbours (no plan up for a team plan). */
export function planTier(group: string, label: string | undefined): { tier: PlanTier; up?: PlanTier; down?: PlanTier } | null {
  const family = planFamily(group);
  for (const ladder of [PLAN_LADDERS[family], PLAN_LADDERS[`${family}-team`]]) {
    const i = label && ladder ? ladder.findIndex((t) => t.match.test(label.trim())) : -1;
    if (!ladder || i < 0) continue;
    const tier = ladder[i]!;
    const up = !tier.team && ladder[i + 1];
    return { tier, ...(up ? { up } : {}), ...(i > 0 ? { down: ladder[i - 1] } : {}) };
  }
  const unknown = TEAM_KIND_UNKNOWN[family];
  return label && unknown?.match.test(label.trim()) ? { tier: unknown } : null;
}

/**
 * A plan label as the screens show it: the team plans' standard and premium in the reader's words
 * (`Team 프리미엄`), every other name as the maker writes it (#258).
 */
export function planLabelText(label: string, lang: 'ko' | 'en'): string {
  const m = /^(team|business) (standard|premium)$/i.exec(label.trim());
  if (!m || lang !== 'ko') return label;
  return `${m[1]} ${m[2]!.toLowerCase() === 'standard' ? '표준' : '프리미엄'}`;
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
}

export interface PlanCheck {
  /**
   * null: numbers only. The plan is not in the table (Enterprise, Free, unknown), a team member's
   * kind was not read, or a team plan has one below to compare with instead (`downSession`).
   */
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
  /**
   * Fewer than four full weeks behind the numbers ('so far'): a verdict's or, with none, the bare
   * numbers'. False once final, and for early.
   */
  provisional: boolean;
  /** Why a provisional verdict is short already: the last seven days reached the weekly or the 5-hour limit. */
  signal?: { weekly: true } | { sessionDays: number };
  /**
   * A team plan's 5-hour record on the plan below, by the maker's multiple: on how many of the days
   * with a 5-hour record it would have been used up (#258), and whether that many make the plan below
   * short by the same rules as `short` (eight days, or three of the last seven before the record is
   * final). A lower bound, like `hitDays`.
   */
  downSession?: { hitDays: number; of: number; short: boolean };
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
  const price = found?.tier.usd ?? null;
  const times = price && input.apiUsdLastMonth && input.apiUsdLastMonth > 0 ? Math.round((input.apiUsdLastMonth / price) * 10) / 10 : undefined;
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
    ...(times ? { times } : {}),
  };
  // Numbers only: no verdict to say, but whether they cover four weeks still shows in the words.
  if (!found) return { verdict: null, ...base, provisional: !final };
  const { tier, up, down } = found;
  const near = { ...(up ? { up } : {}), ...(down ? { down } : {}), provisional: !final };
  // Bars and hit days only count days with a record, so they are lower bounds: short on them is safe early.
  if (shortWeeks >= R.shortWeeks || (hitDays ?? 0) >= R.shortSessionDays) return { verdict: 'short', ...base, ...near };
  if (!final && signal) return { verdict: 'short', ...base, ...near, signal };
  // A team plan with one below: each day's 5-hour use on that plan. It follows every card's rules: the
  // days used up there are a counted fact from the first one (a row), and the sentence waits for seven
  // days of records unless they make the plan below short already, as a short does.
  const downHits = (days: LimitDay[]) => days.filter(([, v]) => (v * tier.session!) / down!.session! >= R.hitPercent).length;
  const downSession: Pick<PlanCheck, 'downSession'> =
    tier.team && down?.session && tier.session && base.sessionDays > 0
      ? (() => {
          const hits = downHits(session);
          const short = hits >= R.shortSessionDays || (!final && downHits(session.filter(([d]) => dayMs(d) > today - 7 * DAY)) >= R.recentSessionDays);
          return { downSession: { hitDays: hits, of: base.sessionDays, short } };
        })()
      : {};
  // No guess from this week's pace: two days of use say little about the weekend, and a wrong short
  // would point at a dearer plan. Until seven days are in, when the first result comes and nothing more.
  if (!final && recordedDays < R.provisionalDays && !downSession.downSession?.short) return { verdict: 'early', ...base, ...near, ...downSession, provisional: false };
  if (tier.shortOnly || (tier.team && down)) return { verdict: null, ...base, ...near, ...downSession };
  // Name multiples: tighter than measured, so a wrong answer says "go down" less often (rank-plan 3장).
  if (down && tier.weekly && down.weekly && peak !== null && !hitDays) {
    const downPeak = Math.round((peak * tier.weekly) / down.weekly);
    if (seen.every((b) => (b * tier.weekly!) / down.weekly! < R.spareUnderPercent)) {
      const saveUsd = tier.usd !== null && down.usd !== null ? Math.round((tier.usd - down.usd) * 100) / 100 : undefined;
      return { verdict: 'spare', ...base, ...near, downPeak, ...(saveUsd ? { saveUsd } : {}) };
    }
  }
  return { verdict: 'fits', ...base, ...near };
}

// ───────────────────────── words

const usd = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;

export interface PlanCheckWords {
  /** The verdict in one sentence, or when the first one comes; null when there is none (numbers only). */
  title: string | null;
  /** The busiest week under it; null on an early card (it would only repeat the limit card's number). */
  sub: string | null;
  /** The plan's price, `월 $100` (or `월 $25부터` when it is one of several); null when unknown. */
  price: string | null;
  rows: Array<[string, string]>;
  /** Under the rows, quieter: an early verdict says when it becomes final. */
  note: string | null;
}

const VERDICT_TITLES: Record<'short' | 'spare' | 'fits', { final: [string, string]; early: [string, string] }> = {
  short: { final: ['지금 요금제로는 모자라요', 'Your plan isn’t enough'], early: ['지금 요금제로는 모자라 보여요', 'So far, your plan doesn’t look like enough'] },
  spare: { final: ['지금 요금제가 넉넉해요', 'Your plan is more than you need'], early: ['지금 요금제가 넉넉해 보여요', 'So far, your plan looks like more than you need'] },
  fits: { final: ['지금 요금제가 딱 맞아요', 'Your plan is the right fit'], early: ['지금 요금제가 딱 맞아 보여요', 'So far, your plan looks like the right fit'] },
};

/** The verdict's one sentence, the card's and the news line's (news.ts): `~아 보여요` before four weeks. */
export function planVerdictTitle(verdict: 'short' | 'spare' | 'fits', provisional: boolean, lang: 'ko' | 'en'): string {
  return VERDICT_TITLES[verdict][provisional ? 'early' : 'final'][lang === 'ko' ? 0 : 1];
}

/**
 * The card's words (docs/copy/plan-and-team-ko-en.md, the admin's choices of item 102). Verdicts call
 * the plan `지금 요금제` (`your plan`): plan names stay in the card's head only, since few people know
 * which of Pro and Max is which. An early verdict ends in `~아 보여요` (`So far, … looks like`).
 *
 * Every line says what only the records and the price table together tell (#258): the limit card
 * already shows the use right now, so no line here repeats it. A team plan's comparison names the plan
 * below (`Team 표준이었다면`): a fact, never a push to another plan.
 */
export function planCheckWords(c: PlanCheck, lang: 'ko' | 'en'): PlanCheckWords {
  const ko = lang === 'ko';
  const R = PLAN_CHECK_RULES;
  const monthly = (t: PlanTier) =>
    t.usd !== null ? (ko ? `월 ${usd(t.usd)}` : `${usd(t.usd)}/mo`) : t.fromUsd ? (ko ? `월 ${usd(t.fromUsd)}부터` : `from ${usd(t.fromUsd)}/mo`) : '';
  const price = (c.tier && monthly(c.tier)) || null;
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
  // Days used up are a fact from the first one; `없어요` over a few days would read as weeks without one.
  const hitRow: Array<[string, string]> =
    c.hitDays === null || (c.hitDays === 0 && c.sessionSpan < R.provisionalDays)
      ? []
      : [[ko ? '5시간 한도를 다 쓴 날' : 'Days you hit the 5-hour limit', c.hitDays === 0 ? (ko ? '없어요' : 'None') : ko ? `${c.sessionDays}일 중 ${c.hitDays}일` : `${c.hitDays} of ${c.sessionDays}`]];
  const timesRow: Array<[string, string]> = c.times ? [[ko ? '지난달, API 요금으로 치면' : 'Last month at API rates', ko ? `구독료의 ${c.times}배` : `${c.times}× your plan price`]] : [];
  // A team plan's plan below, by the 5-hour record: counted over the days with a 5-hour record, like
  // the row above it, so its own label says which limit and which days (the weekly line counts its own).
  const below = c.down ? planLabelText(c.down.name, lang) : '';
  const d = c.downSession;
  const downRow: Array<[string, string]> =
    d && d.hitDays > 0 ? [[ko ? `${below}이었다면 5시간 한도를 다 쓴 날` : `Days over ${below}’s 5-hour limit`, ko ? `${d.of}일 중 ${d.hitDays}일` : `${d.hitDays} of ${d.of}`]] : [];
  const note = c.provisional ? (ko ? '먼저 본 결과예요. 4주가 차면 확실해져요.' : 'Early estimate. Final after 4 weeks of data.') : null;
  switch (c.verdict) {
    case 'early': {
      const left = R.provisionalDays - c.recordedDays;
      return {
        title:
          c.recordedDays === 0
            ? ko
              ? `기록이 ${R.provisionalDays}일 치 모이면 첫 결과가 나와요`
              : `First result after ${R.provisionalDays} days of data`
            : ko
              ? `기록이 ${left}일 치 더 모이면 첫 결과가 나와요`
              : `First result after ${left} more day${left === 1 ? '' : 's'} of data`,
        sub: null,
        price,
        rows: [...downRow, ...hitRow, ...timesRow],
        note: null,
      };
    }
    case 'short': {
      const byWeeks = c.shortWeeks >= R.shortWeeks;
      // Short on 5-hour days alone: the days are the reason, said once in the line and not again below.
      const bySession = !byWeeks && (c.signal ? 'sessionDays' in c.signal : c.hitDays !== null);
      return {
        title: planVerdictTitle('short', c.provisional, lang),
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
        rows: [...(bySession ? [] : hitRow), ...(c.up ? [[ko ? '한 단계 위 요금제' : 'One plan up', monthly(c.up)] as [string, string]] : []), ...timesRow],
        note,
      };
    }
    case 'spare':
      return {
        title: planVerdictTitle('spare', c.provisional, lang),
        sub: peakLine(true),
        price,
        rows: [
          ...(c.downPeak !== undefined ? [[ko ? '한 단계 아래 요금제였다면' : 'Same week, one plan down', ko ? `주간 한도 ${c.downPeak}%` : `${c.downPeak}% of weekly limit`] as [string, string]] : []),
          ...(c.saveUsd ? [[ko ? '한 단계 내리면' : 'One plan down saves', ko ? `월 ${usd(c.saveUsd)} 덜 내요` : `${usd(c.saveUsd)}/mo`] as [string, string]] : []),
          ...timesRow,
        ],
        note,
      };
    case 'fits':
      return {
        title: planVerdictTitle('fits', c.provisional, lang),
        sub: peakLine(false),
        price,
        rows: [...hitRow, ...timesRow],
        note,
      };
    default: {
      // Numbers only. A team plan with one below says whether that plan's 5-hour limit would have done,
      // by the same rules as short: not enough, or enough once a week of 5-hour records shows no day used up.
      const title = !d
        ? null
        : d.short
          ? ko
            ? `${below}이었다면 5시간 한도가 모자랐을 거예요`
            : `${below}’s 5-hour limit wouldn’t have been enough`
          : d.hitDays === 0 && c.sessionSpan >= R.provisionalDays
            ? ko
              ? `${below}이었어도 5시간 한도는 넉넉했을 거예요`
              : `${below}’s 5-hour limit would have been enough`
            : null;
      return { title, sub: peakLine(false), price, rows: [...downRow, ...hitRow, ...timesRow], note: null };
    }
  }
}

// ───────────────────────── accounts

/** What `GET /v1/plan-check` answers. */
export interface PlanCheckResponse {
  today: string;
  limits: Array<{
    group: string;
    accountKey: string;
    weekly: LimitDay[];
    session: LimitDay[];
    since: string | null;
  }>;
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
 * account. A ChatGPT `Team` with a 5-hour limit is on Business Standard: Premium has none
 * (https://help.openai.com/en/articles/8542115, #258). One without says nothing (an old reading).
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
  const keyOf = (p: { providerGroup: string; accountKey?: string | undefined }) => `${p.providerGroup}\n${p.accountKey ?? 'default'}`;
  const fiveHour = new Set(providers.filter((p) => p.windows?.some((w) => w.key === 'session_5h')).map(keyOf));
  const accounts = new Map<string, Omit<PlanCheckAccount, 'check'>>();
  for (const p of providers) {
    if (!p.planLabel || /^(api|vertex)/i.test(p.planLabel)) continue;
    const standard = planFamily(p.providerGroup) === 'chatgpt' && /^(team|business)$/i.test(p.planLabel.trim()) && fiveHour.has(keyOf(p));
    accounts.set(keyOf(p), {
      group: p.providerGroup,
      accountKey: p.accountKey ?? 'default',
      displayName: p.displayName,
      ...(p.accountLabel ? { accountLabel: p.accountLabel } : {}),
      planLabel: standard ? `${p.planLabel.trim()} Standard` : p.planLabel,
    });
  }
  const perGroup = new Map<string, number>();
  for (const a of accounts.values()) perGroup.set(a.group, (perGroup.get(a.group) ?? 0) + 1);
  const order: Record<string, number> = { short: 0, spare: 1, fits: 2, early: 3 };
  const rank = (c: PlanCheck) => order[c.verdict ?? ''] ?? 4;
  const checked = [...accounts.values()].map((a) => {
    const l = answer.limits.find((x) => x.group === a.group && x.accountKey === a.accountKey);
    const check = checkPlan({
      group: a.group,
      planLabel: a.planLabel,
      weekly: l?.weekly ?? [],
      session: l?.session ?? [],
      today: answer.today,
      since: l?.since ?? null,
      apiUsdLastMonth: perGroup.get(a.group) === 1 ? (answer.apiUsdByGroup[a.group] ?? null) : null,
    });
    return { ...a, check };
  });
  // A service's cards stay together (as on the dashboard): the service with the most constrained
  // account first, then the dashboard's order, then most constrained first within the service.
  const services = [...new Set(checked.map((a) => a.group))];
  const best = (group: string) => Math.min(...checked.filter((a) => a.group === group).map((a) => rank(a.check)));
  return checked.sort(
    (x, y) => best(x.group) - best(y.group) || services.indexOf(x.group) - services.indexOf(y.group) || rank(x.check) - rank(y.check),
  );
}
