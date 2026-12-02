import { APP_MARK } from './brand.js';
import { renderBrandLogo } from './brand-icons.js';
import { COLOR_TOKENS, FONT_STACK, type ThemeName } from './design-tokens.js';
import { formatTokenCount, type NumberUnits } from './number-units.js';
import { PROVIDER_GROUP_LABELS, type WidgetProviderView, type WidgetSummaryResponse } from './schemas.js';

/**
 * 값어치 공유 카드 (docs/design/pro 5장): one 1200 × 630 picture drawn here, so the web (canvas) and
 * the phone (react-native-svg) save the same image. Nothing is published: the person shares the file.
 */
export const SHARE_CARD_SIZE = { width: 1200, height: 630 } as const;

export type ShareCardKind = 'value' | 'tokens' | 'receipt';
export type ShareCardPeriod = 'this' | 'last';

export interface ShareCardData {
  /** The calendar month, in the summary's time zone. */
  year: number;
  /** 1–12. */
  month: number;
  /** API-equivalent USD (`cost_basis = api_equivalent`); billed spend is never added. */
  apiCostUsd: number;
  tokens: number;
  /** Tokens per day from the 1st (to today in this month, to the last day last month). */
  daily: number[];
  /** Per service, most tokens first. */
  services: Array<{ group: string; tokens: number; apiCostUsd: number }>;
}

/**
 * Monthly list prices (USD) by plan name, to fill 구독료 in. A guess the person can correct on the
 * card screen (kept on that device). Unknown and team or enterprise plans count as unknown. Sources
 * and the plans' order: plan-check.ts PLAN_LADDERS (read 2026-12-02); ChatGPT `Pro` is one of $100,
 * $200 or $500 and stays the $200 guess.
 */
const PLAN_PRICES: Record<string, Array<[RegExp, number]>> = {
  claude: [[/^(max 20x|ultra)$/i, 200], [/^max( 5x)?$/i, 100], [/^pro$/i, 20], [/^free$/i, 0]],
  chatgpt: [[/^pro$/i, 200], [/^plus$/i, 20], [/^free$/i, 0]],
  google: [[/ultra 5x/i, 99.99], [/ultra/i, 199.99], [/pro/i, 19.99], [/plus/i, 4.99], [/^free$/i, 0]],
  grok: [[/heavy/i, 300], [/supergrok/i, 30], [/^free$/i, 0]],
};

/**
 * 구독료: the sum of every account's plan price; `null` when no plan is known (the card asks for it).
 * Gemini and Antigravity under one Google account are one subscription.
 */
export function monthlySubscriptionUsd(providers: readonly Pick<WidgetProviderView, 'providerGroup' | 'accountKey' | 'planLabel'>[]): number | null {
  const seen = new Map<string, number>();
  for (const p of providers) {
    const family = p.providerGroup === 'gemini' || p.providerGroup === 'antigravity' ? 'google' : p.providerGroup;
    const price = p.planLabel ? PLAN_PRICES[family]?.find(([re]) => re.test(p.planLabel!))?.[1] : undefined;
    if (price === undefined) continue;
    const key = family === 'google' && p.accountKey ? `google:${p.accountKey}` : `${p.providerGroup}:${p.accountKey ?? ''}`;
    seen.set(key, Math.max(seen.get(key) ?? 0, price));
  }
  if (seen.size === 0) return null;
  return Math.round([...seen.values()].reduce((a, b) => a + b, 0) * 100) / 100;
}

/** The month's numbers from a summary asked with `days` ≥ 62 and `costByGroup=1`. */
export function buildShareCardData(summary: Pick<WidgetSummaryResponse, 'dailyHistory'>, period: ShareCardPeriod): ShareCardData | null {
  const today = summary.dailyHistory.at(-1)?.date;
  if (!today) return null;
  let year = Number(today.slice(0, 4));
  let month = Number(today.slice(5, 7));
  if (period === 'last') {
    month -= 1;
    if (month === 0) {
      month = 12;
      year -= 1;
    }
  }
  const prefix = `${year}-${String(month).padStart(2, '0')}-`;
  const days = period === 'this' ? Number(today.slice(8, 10)) : new Date(Date.UTC(year, month, 0)).getUTCDate();
  const daily = Array.from({ length: days }, () => 0);
  const byGroup = new Map<string, { tokens: number; apiCostUsd: number }>();
  let apiCostUsd = 0;
  for (const point of summary.dailyHistory) {
    if (!point.date.startsWith(prefix)) continue;
    const day = Number(point.date.slice(8, 10));
    if (day >= 1 && day <= days) daily[day - 1] = point.totalTokens;
    apiCostUsd += point.apiEquivalentCostUsd;
    for (const [group, tokens] of Object.entries(point.tokensByGroup ?? {})) {
      const g = byGroup.get(group) ?? { tokens: 0, apiCostUsd: 0 };
      g.tokens += tokens;
      byGroup.set(group, g);
    }
    for (const [group, usd] of Object.entries(point.apiCostByGroup ?? {})) {
      const g = byGroup.get(group) ?? { tokens: 0, apiCostUsd: 0 };
      g.apiCostUsd += usd;
      byGroup.set(group, g);
    }
  }
  return {
    year,
    month,
    apiCostUsd,
    tokens: daily.reduce((a, b) => a + b, 0),
    daily,
    services: [...byGroup.entries()]
      .map(([group, v]) => ({ group, ...v }))
      .filter((s) => s.tokens > 0)
      .sort((a, b) => b.tokens - a.tokens),
  };
}

/** The value comparison exists only when the month's API equivalent beats the subscription. */
export function shareCardCompares(data: Pick<ShareCardData, 'apiCostUsd'>, subscriptionUsd: number | null): subscriptionUsd is number {
  return subscriptionUsd !== null && subscriptionUsd > 0 && data.apiCostUsd > subscriptionUsd;
}

/** The kinds that can be made: tokens only when costs are hidden; the receipt needs the comparison. */
export function shareCardKinds(data: Pick<ShareCardData, 'apiCostUsd'>, subscriptionUsd: number | null, hideCost: boolean): ShareCardKind[] {
  if (hideCost) return ['tokens'];
  return shareCardCompares(data, subscriptionUsd) ? ['value', 'tokens', 'receipt'] : ['value', 'tokens'];
}

const WORDS = {
  ko: {
    month: (y: number, m: number) => `${y}년 ${m}월`,
    api: 'API 환산 추정 사용액',
    times: (sub: string, x: string) => `구독료 ${sub}의 ${x}배`,
    saved: (usd: string) => `아낀 금액 ${usd}`,
    tokensLabel: '토큰 사용량',
    rank: (n: number) => `지난주 리더보드 ${n}위`,
    tokens: (n: string) => `${n} 토큰`,
    total: 'API 환산 추정 합계',
    subscription: '구독료',
    savedLabel: '아낀 금액',
  },
  en: {
    month: (y: number, m: number) => `${['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][m - 1]} ${y}`,
    api: 'Estimated API-equivalent spend',
    times: (sub: string, x: string) => `${x}× the ${sub} subscription`,
    saved: (usd: string) => `Saved ${usd}`,
    tokensLabel: 'Tokens used',
    rank: (n: number) => `#${n} on last week's leaderboard`,
    tokens: (n: string) => `${n} tokens`,
    total: 'Estimated API-equivalent total',
    subscription: 'Subscription',
    savedLabel: 'Saved',
  },
} as const;

/** `$240`, `~$4,870`; under $10 with cents. */
export function formatShareUsd(usd: number, approx = false): string {
  const n = Math.max(0, usd);
  const body = n < 10 ? n.toFixed(2) : Math.round(n).toLocaleString('en-US');
  return `${approx ? '~' : ''}$${body}`;
}

/** `20` at ten or more, `4.2` below. */
export function formatTimes(ratio: number): string {
  return ratio >= 10 ? String(Math.floor(ratio)) : (Math.floor(ratio * 10) / 10).toFixed(1);
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Rough advance of a string in em, to place things after text whose width the SVG cannot measure. */
function textEm(s: string): number {
  let w = 0;
  for (const ch of s) {
    w += /[\u3131-\uD79D]/.test(ch) ? 0.95
      : /[ijl.,:;'| ]/.test(ch) ? 0.27
      : /[ftr]/.test(ch) ? 0.36
      : /[mwMW@]/.test(ch) ? 0.86
      : /[A-Z$~%]/.test(ch) ? 0.66
      : /[0-9]/.test(ch) ? 0.6
      : 0.56;
  }
  return w;
}

export interface ShareCardOptions {
  kind: ShareCardKind;
  theme: ThemeName;
  lang: 'ko' | 'en';
  units: NumberUnits;
  /** `@hismethod` or a leaderboard name; absent when 이름 표시 is off. */
  name?: string;
  /** Needed by `value` (the comparison line) and `receipt`. */
  subscriptionUsd: number | null;
  /** Last week's leaderboard rank, a line under the `tokens` card's number (옵션 순위 표시, once it is open and the person takes part). */
  rank?: number;
  /**
   * A baked picture of a logo (data URI) in place of its vector: react-native-svg on Android cannot
   * draw Antigravity's userSpaceOnUse mask and blur away from the canvas origin.
   */
  logoImages?: Partial<Record<string, string>>;
}

/** The card as an SVG document, 1200 × 630, square corners and an opaque background. */
export function renderShareCardSvg(data: ShareCardData, opts: ShareCardOptions): string {
  const { width: W, height: H } = SHARE_CARD_SIZE;
  const c = COLOR_TOKENS[opts.theme];
  const w = WORDS[opts.lang];
  const mono = opts.theme === 'dark' ? '#FFFFFF' : '#000000';
  const font = esc(FONT_STACK.sans);
  const L = 64;
  const R = W - 64;
  const text = (x: number, y: number, s: string, size: number, fill: string, extra = '') =>
    `<text x="${x}" y="${y}" font-size="${size}" fill="${fill}"${extra}>${esc(s)}</text>`;
  const logo = (group: string, x: number, y: number, size: number, i: number) => {
    const href = opts.logoImages?.[group];
    if (href) return `<image x="${x}" y="${y}" width="${size}" height="${size}" href="${href}"/>`;
    return `<g transform="translate(${x} ${y}) scale(${size / 24})">${renderBrandLogo(group, mono, `sc${i}${group}-`)}</g>`;
  };
  const mark = (x: number, y: number, size: number) => {
    const s = size / 600;
    return `<g transform="translate(${x} ${y}) scale(${s}) translate(-212 -212)"><path d="${APP_MARK.lit}" fill="${c.ink}"/><path d="${APP_MARK.used}" fill="${c.ink}" opacity="${APP_MARK.usedOpacity}"/></g>`;
  };
  const site = (y: number, size = 28) => {
    const tw = textEm('usage.day') * size;
    return mark(R - tw - size * 1.35, y - size * 0.82, size * 1.05) + text(R, y, 'usage.day', size, c.ink, ' font-weight="600" text-anchor="end"');
  };
  const tokens = (n: number) => formatTokenCount(n, opts.units);
  const compares = shareCardCompares(data, opts.subscriptionUsd);
  const sub = opts.subscriptionUsd ?? 0;
  const month = w.month(data.year, data.month);
  const parts: string[] = [];

  if (opts.kind === 'receipt') {
    const dash = (y: number) => `<line x1="${L}" y1="${y}" x2="${R}" y2="${y}" stroke="${c.lineStrong}" stroke-width="2" stroke-dasharray="6 6"/>`;
    parts.push(mark(L, 46, 32), text(L + 46, 72, 'Usage.day', 28, c.ink, ' font-weight="600"'), text(R, 72, month, 26, c.ink2, ' text-anchor="end"'), dash(108));
    // Up to four rows; a fifth service and beyond share the last one.
    const rows = data.services.length > 4 ? [...data.services.slice(0, 3), data.services.slice(3).reduce((a, s) => ({ group: '', tokens: a.tokens + s.tokens, apiCostUsd: a.apiCostUsd + s.apiCostUsd }), { group: '', tokens: 0, apiCostUsd: 0 })] : data.services;
    const gap = rows.length > 3 ? 42 : 56;
    rows.forEach((r, i) => {
      const y = 160 + i * gap;
      const name = r.group ? (PROVIDER_GROUP_LABELS[r.group] ?? r.group) : opts.lang === 'ko' ? '그 밖' : 'Others';
      if (r.group) parts.push(logo(r.group, L, y - 24, 30, i));
      parts.push(text(L + 46, y, name, 28, c.ink), text(L + 46 + textEm(name) * 28 + 16, y, w.tokens(tokens(r.tokens)), 22, c.ink2));
      parts.push(text(R, y, formatShareUsd(r.apiCostUsd, true), 28, c.ink, ' text-anchor="end"'));
    });
    const top = 160 + (rows.length - 1) * gap + 44;
    parts.push(dash(top), text(L, top + 52, w.total, 26, c.ink2), text(R, top + 52, formatShareUsd(data.apiCostUsd, true), 28, c.ink, ' text-anchor="end"'));
    parts.push(text(L, top + 104, w.subscription, 26, c.ink2), text(R, top + 104, `−${formatShareUsd(sub)}`, 28, c.ink, ' text-anchor="end"'));
    parts.push(dash(top + 142), text(L, top + 200, w.savedLabel, 34, c.ink, ' font-weight="600"'));
    parts.push(text(R, top + 202, formatShareUsd(data.apiCostUsd - sub, true), 42, c.ink, ' font-weight="700" text-anchor="end"'));
    if (opts.name) parts.push(text(L, H - 36, opts.name, 24, c.ink2));
    parts.push(text(R, H - 36, 'usage.day', 24, c.ink2, ' text-anchor="end"'));
  } else {
    parts.push(text(L, 82, month, 26, c.ink2));
    if (opts.name) parts.push(text(R, 82, opts.name, 26, c.ink2, ' text-anchor="end"'));
    parts.push(`<line x1="${L}" y1="500" x2="${R}" y2="500" stroke="${c.line}" stroke-width="2"/>`);

    if (opts.kind === 'value') {
      parts.push(text(L, 202, w.api, 26, c.ink2), text(L - 4, 342, formatShareUsd(data.apiCostUsd, true), 140, c.ink, ' font-weight="700" letter-spacing="-3"'));
      if (compares) {
        const left = w.times(formatShareUsd(sub), formatTimes(data.apiCostUsd / sub));
        const lx = L + textEm(left) * 32 + 22;
        parts.push(text(L, 406, left, 32, c.ink, ' font-weight="500"'));
        parts.push(`<line x1="${lx}" y1="382" x2="${lx}" y2="410" stroke="${c.lineStrong}" stroke-width="2"/>`);
        parts.push(text(lx + 22, 406, w.saved(formatShareUsd(data.apiCostUsd - sub, true)), 32, c.ink, ' font-weight="500"'));
      }
      data.services.slice(0, 5).forEach((s, i) => parts.push(logo(s.group, L + i * 48, 534, 38, i)));
      parts.push(text(L + Math.min(5, data.services.length) * 48 + 14, 564, w.tokens(tokens(data.tokens)), 28, c.ink2));
      parts.push(site(564));
    } else {
      const big = tokens(data.tokens);
      parts.push(text(L, 230, w.tokensLabel, 26, c.ink2), text(L - 4, 372, big, 150, c.ink, ' font-weight="700" letter-spacing="-3"'));
      if (opts.rank) parts.push(text(L, 428, w.rank(opts.rank), 32, c.ink, ' font-weight="600"'));
      // The month's days as bars beside the number; a day with nothing is a short dash.
      const x0 = Math.max(394, L + textEm(big) * 150 * 0.94 + 40);
      const n = Math.max(1, data.daily.length);
      const step = (R - x0) / n;
      const bw = Math.max(3, step * 0.62);
      const max = Math.max(1, ...data.daily);
      data.daily.forEach((v, i) => {
        const h = v > 0 ? Math.max(10, (v / max) * 184) : 4;
        parts.push(`<rect x="${(x0 + i * step).toFixed(1)}" y="${(372 - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" fill="${c.ink}"${v > 0 ? '' : ` opacity="0.55"`}/>`);
      });
      // Services along the bottom, as many as fit before usage.day.
      let x = L;
      const limit = R - textEm('usage.day') * 28 - 80;
      data.services.forEach((s, i) => {
        const name = PROVIDER_GROUP_LABELS[s.group] ?? s.group;
        const value = tokens(s.tokens);
        const wdt = 46 + textEm(name) * 26 + 10 + textEm(value) * 26 + 34;
        if (x + wdt > limit) return;
        parts.push(logo(s.group, x, 537, 34, i), text(x + 46, 564, name, 26, c.ink2), text(x + 46 + textEm(name) * 26 + 10, 564, value, 26, c.ink, ' font-weight="600"'));
        x += wdt;
      });
      parts.push(site(564));
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="${font}"><rect width="${W}" height="${H}" fill="${c.surface}"/>${parts.join('')}</svg>`;
}
