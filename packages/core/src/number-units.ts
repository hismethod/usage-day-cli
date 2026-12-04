/**
 * How token counts read: Korean units (만·억·조, the default in Korean) or K·M·B (the default
 * elsewhere). The app's and the web's 보기 setting; a token widget can pick its own. Absent means the
 * language's default. Money is never written this way.
 */
export type NumberUnits = 'ko' | 'intl';

export const defaultNumberUnits = (lang: string): NumberUnits => (lang === 'ko' ? 'ko' : 'intl');

/** A saved choice, or undefined for the language's default. */
export const parseNumberUnits = (v: unknown): NumberUnits | undefined => (v === 'ko' || v === 'intl' ? v : undefined);

const KO_UNITS: Array<[number, string]> = [
  [1e12, '조'],
  [1e8, '억'],
  [1e4, '만'],
];

const grouped = (n: number) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/** Three significant digits, trailing zeros dropped (`1.38`, `74.9`, `1.4`); a thousand and up whole, grouped (`3,351`). */
function sig3(x: number): string {
  if (x >= 999.5) return grouped(x);
  const s = x.toFixed(x >= 99.95 ? 0 : x >= 9.995 ? 1 : 2);
  return s.includes('.') ? s.replace(/\.?0+$/, '') : s;
}

/**
 * `9,820`, `1.23만`, `3,351만`, `1.38억`, `74.9억`, `1,234억`, `1.2조`: under 만 the whole number,
 * then the largest unit that leaves at least 1 in three significant digits; a count that would round
 * to 10,000 of a unit reads as 1 of the next (`1억`, not `10,000만`). Same rule as Swift
 * `Format.tokens` and Kotlin `compact` (the same cases are tested there).
 */
export function formatKoreanCount(tokens: number): string {
  const n = Math.max(0, tokens);
  for (let i = 0; i < KO_UNITS.length; i++) {
    const [scale, unit] = KO_UNITS[i]!;
    if (n < scale) continue;
    const x = n / scale;
    // 9,999.5만 rounds to 10,000만: say 1억 instead.
    if (x >= 9_999.5 && i > 0) return `${sig3(n / KO_UNITS[i - 1]![0])}${KO_UNITS[i - 1]![1]}`;
    return `${sig3(x)}${unit}`;
  }
  return Math.round(n) >= 10_000 ? '1만' : grouped(n);
}

const INTL_UNITS: Array<[number, string]> = [
  [1e12, 'T'],
  [1e9, 'B'],
  [1e6, 'M'],
  [1e3, 'K'],
];

/**
 * `840`, `1.2K`, `84M`, `320M`, `1.38B`, `1.24T` (#254): three significant digits, trailing zeros
 * dropped, the same steps as the Korean units; a count that would round to 1,000 of a unit reads as
 * 1 of the next. Or the Korean units. The home screen widgets' Swift and Kotlin copies change with
 * the next store build.
 */
export function formatTokenCount(tokens: number, units: NumberUnits): string {
  if (units === 'ko') return formatKoreanCount(tokens);
  const n = Math.max(0, tokens);
  for (let i = 0; i < INTL_UNITS.length; i++) {
    const [scale, unit] = INTL_UNITS[i]!;
    if (n < scale) continue;
    const x = n / scale;
    if (x >= 999.5 && i > 0) return `${sig3(n / INTL_UNITS[i - 1]![0])}${INTL_UNITS[i - 1]![1]}`;
    return `${sig3(x)}${unit}`;
  }
  return Math.round(n) >= 1_000 ? '1K' : String(Math.round(n));
}
