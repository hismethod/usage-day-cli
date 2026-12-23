import type { DashboardAccount, DashboardPeriod, DashboardPeriodName, DashboardPoint, DashboardResponse } from './dashboard.js';
import { OTHER_MODELS, UNKNOWN_MODEL } from './vocabulary.js';

// 사용 기록 as every screen reads it (#254, #261): the web and the phone app draw the same numbers.
// Words stay with each screen; docs/design/web-dashboard/README.md has the layout and the copy.

const DAY_MS = 86_400_000;

export interface DashboardSegment {
  model: string;
  totalTokens: number;
  /** Index in the period palette, even when earlier models are absent from this bar. */
  index: number;
}

/** The same opaque greys on web and native. Spread the first three like the landing,
 * leaving room for a fourth, a fifth (or other), and unknown. */
export function dashboardModelColor(index: number, count: number, dark: boolean): string {
  const shades = dark
    ? ['#f5f5f7', '#c4c4c8', '#96969b', '#727277', '#56565b', '#424247']
    : ['#1d1d1f', '#525257', '#7d7d80', '#a2a2a7', '#c4c4c8', '#dedee2'];
  const last = count > 5 ? 5 : count > 2 ? 4 : 2;
  return shades[Math.round(index * last / Math.max(1, count - 1))]!;
}

export interface DashboardBar {
  key: string;
  /** null: before recording began (or after today), an empty slot; 0 a day recorded with nothing. */
  tokens: number | null;
  top: DashboardPoint['topModels'];
  segments: DashboardSegment[];
  /** Tokens before model tracking, distinct from a tracked but unnamed model. */
  untracked: number;
}

export interface DashboardPeriodView {
  p: DashboardPeriod;
  month: boolean;
  bars: DashboardBar[];
  legend: DashboardSegment[];
  tracked: number;
  /** The last bar with a record (today, this month): the line above the bars speaks of it unless one is picked. */
  last: number;
  /** Per day recorded: from the first record (or the period's start) to today (or its end). */
  avg: number;
  peak: DashboardBar | null;
  /** Rounded % from the period before; null unless it was recorded from its start. */
  change: number | null;
  /** The month before the period's own (1–12): what 지난달 is compared with (`10월보다`). */
  monthBefore: number;
  /** Recording began inside the period (`11월 28일부터 모았어요`); null otherwise. Never with `change`. */
  since: string | null;
}

const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;

/** One period: bars with recorded-but-empty days as 0, the tiles' numbers, the line under them. */
export function readDashboardPeriod(history: DashboardResponse, name: DashboardPeriodName): DashboardPeriodView {
  const p = history.periods[name];
  const month = p.grain === 'month';
  const since = history.since;
  const stack = p.modelStack ?? [];
  const legend = stack.map(({ model, totalTokens }, index) => ({ model, index, totalTokens }));
  const bars: DashboardBar[] = p.points.map((point, i) => {
    const recorded = since !== null && (month ? point.date >= since.slice(0, 7) : point.date >= since) && point.date <= history.today.slice(0, point.date.length);
    const segments = legend.map((entry) => ({ ...entry, totalTokens: stack[entry.index]!.tokens[i]! })).filter((m) => m.totalTokens > 0);
    const tokens = point.totalTokens ?? (recorded ? 0 : null);
    const untracked = stack.length ? Math.max(0, (tokens ?? 0) - segments.reduce((n, m) => n + m.totalTokens, 0)) : 0;
    return { key: point.date, tokens, top: point.topModels, segments, untracked };
  });
  const from = since !== null && since > p.from ? since : p.from;
  const to = p.to < history.today ? p.to : history.today;
  const peak = bars.reduce<DashboardBar | null>((best, b) => (b.tokens !== null && b.tokens > 0 && (!best || b.tokens > best.tokens!) ? b : best), null);
  const before = new Date(`${p.from}T00:00:00Z`);
  before.setUTCMonth(before.getUTCMonth() - 1);
  const change = p.previousTotalTokens !== null && p.previousTotalTokens > 0 ? Math.round(((p.totalTokens - p.previousTotalTokens) / p.previousTotalTokens) * 100) : null;
  return {
    p,
    month,
    bars,
    legend,
    tracked: legend.reduce((n, m) => n + m.totalTokens, 0),
    last: bars.reduce((at, b, i) => (b.tokens !== null ? i : at), bars.length - 1),
    avg: p.totalTokens / Math.max(1, daysBetween(from, to)),
    peak,
    change,
    monthBefore: before.getUTCMonth() + 1,
    since: change === null && since !== null && since > p.from ? since : null,
  };
}

/** A part of a whole as the lists say it: a rounded whole %, `<1%` under half a percent. */
export function dashboardShare(part: number, whole: number): string {
  const pct = whole > 0 ? (part / whole) * 100 : 0;
  return pct > 0 && pct < 0.5 ? '<1%' : `${Math.round(pct)}%`;
}

/**
 * By model: the top four and 그 밖 (OTHER_MODELS), or up to five as they are (a 그 밖 of one model
 * says nothing). Only tokens whose model is known: `model: null` is a collector from before #252.
 * 알 수 없음 (UNKNOWN_MODEL, a log that named no model) is not a model: it goes last, after 그 밖, and
 * alone it makes no list at all (#297).
 */
export function dashboardModelRows(p: DashboardPeriod): Array<{ model: string; totalTokens: number }> {
  const known = p.models.filter((m): m is typeof m & { model: string } => m.model !== null).map(({ model, totalTokens }) => ({ model, totalTokens }));
  const named = known.filter((m) => m.model !== UNKNOWN_MODEL && m.model !== OTHER_MODELS);
  const other = known.find((m) => m.model === OTHER_MODELS);
  if (!named.length && !other) return [];
  const unknown = known.filter((m) => m.model === UNKNOWN_MODEL);
  // The collector may have combined its own tail before we group the period.
  const rows = named.length <= 5 && !other ? named : [
    ...named.slice(0, 4),
    { model: OTHER_MODELS, totalTokens: named.slice(4).reduce((n, m) => n + m.totalTokens, other?.totalTokens ?? 0) },
  ];
  return [...rows, ...unknown];
}

/** By account: each service with its accounts, the busiest service first and, within one, the busiest account. */
export function dashboardAccountGroups(p: DashboardPeriod): Array<{ group: string; accounts: DashboardAccount[]; totalTokens: number }> {
  return [...new Set(p.accounts.map((a) => a.providerGroup))]
    .map((group) => {
      const accounts = p.accounts.filter((a) => a.providerGroup === group).sort((x, y) => y.totalTokens - x.totalTokens);
      return { group, accounts, totalTokens: accounts.reduce((n, a) => n + a.totalTokens, 0) };
    })
    .sort((x, y) => y.totalTokens - x.totalTokens);
}

/**
 * The fourth tile, the cost line under today's token number as it was: the API-equivalent as the
 * number with what was billed small under it; billed alone, that as the number; neither, `–`.
 */
export function dashboardCost(p: DashboardPeriod): { label: 'api' | 'billed'; usd: number | null; billedUsd: number | null } {
  const { apiEquivalentCostUsd: api, billedCostUsd: billed } = p;
  if (api > 0) return { label: 'api', usd: api, billedUsd: billed > 0 ? billed : null };
  return billed > 0 ? { label: 'billed', usd: billed, billedUsd: null } : { label: 'api', usd: null, billedUsd: null };
}

/** Models began after the tokens (a collector updated later): `11월 3일부터 모은 모델 기록이에요` under the list. */
export function dashboardModelsSince(history: DashboardResponse, p: DashboardPeriod): string | null {
  const m = history.modelsSince;
  return m !== null && m > p.from && m > (history.since ?? '') ? m : null;
}

/** One account in all: 계정별 steps aside and 모델별 takes the width (judged on 30 days, so a switch never moves it). */
export const dashboardSingleAccount = (history: DashboardResponse) => history.periods['30d'].accounts.length <= 1;

/**
 * One account's 7일 and 30일 as 사용 기록 counts them (the viewer's days, every PC's stored hours), so an
 * account's detail says the same number as 사용 기록's 계정별 (#298): the PC's own count is as of its
 * last sync, on a rolling window. Only the periods that list the account; the caller keeps its own otherwise.
 */
export function dashboardAccountTokens(
  history: DashboardResponse | null | undefined,
  view: { providerGroup: string; accountKey?: string | undefined },
): Partial<Record<'7d' | '30d', number>> {
  if (!history) return {};
  const key = (k: string | undefined) => (k === undefined || k === 'default' ? '' : k);
  const out: Partial<Record<'7d' | '30d', number>> = {};
  for (const p of ['7d', '30d'] as const) {
    const found = history.periods[p]?.accounts.find((a) => a.providerGroup === view.providerGroup && key(a.accountKey) === key(view.accountKey));
    if (found) out[p] = found.totalTokens;
  }
  return out;
}
