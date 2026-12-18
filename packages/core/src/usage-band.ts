import { medianOf } from './leaderboard.js';

/**
 * 나만 보는 지난주 위치 (item 232, 안 1): where a person's tokens in the last finished week (UTC Monday to
 * Sunday) stand among everyone's who connected a PC, said as a band only, never a rank or a head count.
 * A band must hold at least BAND_MIN_PEOPLE people, so with few people a narrower band gives way to
 * the next wider one; under BAND_MIN_POOL people nothing is said.
 */
export const USAGE_BANDS = [1, 5, 10, 25, 50] as const;
/** 상위 N% (in the top N%), or `lower`: 하위 50% (below the median). */
export type UsageBand = (typeof USAGE_BANDS)[number] | 'lower';
export const BAND_MIN_PEOPLE = 10;
export const BAND_MIN_POOL = 20;

/** `GET /v1/usage-band`: the viewer's band for the last finished week, or null (none counted, too few people, no tokens). */
export interface UsageBandResponse {
  band: UsageBand | null;
}

/**
 * One week's bands at once: from `pool` (each compared person's total) to a function giving a total its
 * band. A total outside the pool (the admin, never compared) is not counted in: below the median it is
 * 가운데보다 적게, at or above it the band of the highest pool total it reaches and at least 50% 안, and
 * only ever a band the compared people already see. N% 안 holds the totals whose place is within N% of everyone, a tie sharing the middle of the
 * places it spans (12 tied first stand 6.5th); 50% 안 is the median or above; lower is below the median.
 * Everyone sees only their narrowest band, and each band must be seen by BAND_MIN_PEOPLE or more: too few
 * for a band wait for the next wider one, and too few left for 50% 안 take the band before it along.
 */
export function usageBands(pool: readonly number[]): (total: number) => UsageBand | null {
  const desc = pool.filter((v) => v > 0).sort((a, b) => b - a);
  const n = desc.length;
  if (n < BAND_MIN_POOL) return () => null;
  // Each distinct total: its shared place and how many have it.
  const totals = new Map<number, { place: number; people: number }>();
  for (let i = 0; i < n; ) {
    let j = i;
    while (j < n && desc[j] === desc[i]) j += 1;
    totals.set(desc[i]!, { place: (i + 1 + j) / 2, people: j - i });
    i = j;
  }
  const mid = medianOf(desc);
  const shown = new Map<number, UsageBand>();
  const seenBy = (values: number[]) => values.reduce((sum, v) => sum + totals.get(v)!.people, 0);
  let last: number[] = [];
  for (const p of USAGE_BANDS) {
    const inside = [...totals].filter(([v, t]) => !shown.has(v) && (p === 50 ? v >= mid : t.place <= (p * n) / 100)).map(([v]) => v);
    const people = seenBy(inside);
    if (people === 0) continue;
    if (people >= BAND_MIN_PEOPLE) last = inside;
    else if (p === 50) last = [...last, ...inside];
    else continue;
    for (const v of last) shown.set(v, p);
  }
  const lower = [...totals.keys()].filter((v) => v < mid);
  const lowerStands = seenBy(lower) >= BAND_MIN_PEOPLE;
  if (lowerStands) for (const v of lower) shown.set(v, 'lower');
  const fiftyStands = [...shown.values()].includes(50);
  const highFirst = [...totals.keys()];
  return (total) => {
    if (total <= 0) return null;
    if (total < mid) return lowerStands ? 'lower' : null;
    // Its band is the one of the highest total it reaches, unless that is below the median (between two ties).
    const reached = shown.get(highFirst.find((v) => v <= total) ?? Number.NaN);
    return reached !== undefined && reached !== 'lower' ? reached : fiftyStands ? 50 : null;
  };
}

export function parseUsageBand(raw: unknown): UsageBand | null {
  if (raw === 'lower') return 'lower';
  const n = Number(raw);
  return (USAGE_BANDS as readonly number[]).includes(n) ? (n as UsageBand) : null;
}

/** The card's big words (web dashboard and app alike): how much was used, not how well anyone works. */
export function usageBandTitle(band: UsageBand, lang: 'ko' | 'en'): string {
  if (lang === 'ko') return band === 'lower' ? '하위 50%' : `상위 ${band}%`;
  return band === 'lower' ? 'Bottom 50%' : `Top ${band}%`;
}

/** The small line under them: what is compared, and with whom. */
export function usageBandCaption(lang: 'ko' | 'en'): string {
  return lang === 'ko' ? '지난주 토큰 사용량 · PC를 연결한 사람 중' : 'Last week’s tokens · among connected PC users';
}

/**
 * The card's bar reads as more used, longer, like every bar on the screens: five equal pieces, left to
 * right 하위 50% → 상위 50% → 25% → 10% → 5%, with a tick at each piece's right end (50, 25, 10, 5) and
 * the bar's right end the 1% line. A band fills up to its own tick and never past it (상위 25% stops at
 * the 25% tick, 상위 1% fills it all); 하위 50% passes no tick, so it fills half the first piece.
 */
export const USAGE_BAND_TICKS = [50, 25, 10, 5, 1] as const;
/** The bar's one spoken name; its ticks stay silent so a screen reader never reads them one by one. */
export function usageBandBarLabel(band: UsageBand, lang: 'ko' | 'en'): string {
  return `${lang === 'ko' ? '지난주 토큰 사용량' : 'Last week’s tokens'}, ${usageBandTitle(band, lang).toLowerCase()}`;
}
/** How many pieces the band fills, from the left: 0.5 to 5. */
export function usageBandFill(band: UsageBand): number {
  return band === 'lower' ? 0.5 : USAGE_BAND_TICKS.indexOf(band) + 1;
}

/** The card's ?: what is compared, that it is only how much, and that only the viewer sees it. */
export function usageBandHint(lang: 'ko' | 'en'): string {
  return lang === 'ko'
    ? '지난주 월요일부터 일요일까지(UTC) 쓴 토큰을 PC를 연결한 다른 사람들과 비교했어요. 잘 쓰는 정도가 아니라 쓴 양만 봐요. 사람이 적으면 범위를 넓게 보여 줘요. 이 카드는 나만 볼 수 있어요.'
    : 'Your tokens from Monday to Sunday (UTC) last week, compared with everyone else who connected a PC. It shows how much you used, not how well. With fewer people, the range is wider. Only you can see this card.';
}
