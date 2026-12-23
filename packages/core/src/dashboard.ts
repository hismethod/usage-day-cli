import { DEFAULT_ACCOUNT_KEY, resolveProviderGroup, type HourlyTokenBucket, type SourceType } from './schemas.js';
import { OTHER_MODELS } from './vocabulary.js';
import { dashboardModelRows } from './dashboard-view.js';
import { modelBaseId } from './model-names.js';
import {
  countedOnce,
  formatLocalDateKey,
  getLocalDayStartMs,
  oneKeyPerLocalLog,
  poolUnattributedLogs,
  type StoredDeviceSnapshot,
  type StoredHourlyBucketRecord,
  type TimezoneOptions,
} from './aggregation.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** A stored model's tokens for one UTC day (`YYYY-MM-DD`) or, past the 35 days kept as days, one UTC month (`YYYY-MM`) (#252). */
export interface StoredModelTokens {
  deviceId: string;
  providerId: string;
  sourceType: SourceType;
  /** Absent for sources that name no account. */
  accountKey?: string;
  period: string;
  model: string;
  totalTokens: number;
}

/** The dashboard's 사용 기록 periods (#254): days for the first three, months for the last. */
export const DASHBOARD_PERIODS = ['7d', '30d', 'lastMonth', '12m'] as const;
export type DashboardPeriodName = (typeof DASHBOARD_PERIODS)[number];

export interface DashboardPoint {
  /** A local date (`YYYY-MM-DD`), or a local month (`YYYY-MM`) for `12m`. */
  date: string;
  /** null: nothing was recorded then (not the same as 0). */
  totalTokens: number | null;
  /** The two models used most then (UNKNOWN_MODEL and OTHER_MODELS included), most first. */
  topModels: Array<{ model: string; totalTokens: number }>;
}

export interface DashboardAccount {
  providerGroup: string;
  /** Absent for a source that names no account. */
  accountKey?: string;
  accountLabel?: string;
  displayName: string;
  planLabel?: string;
  totalTokens: number;
  /** The first local date anything of this account was recorded (`11월 28일부터 모았어요`). */
  since: string;
}

export interface DashboardModel {
  /** null: tokens recorded without model days (a collector from before #252). */
  model: string | null;
  totalTokens: number;
  byGroup: Record<string, number>;
}

export interface DashboardPeriod {
  grain: 'day' | 'month';
  /** First and last local date of the period, both included. */
  from: string;
  to: string;
  points: DashboardPoint[];
  /** One column per legend entry, tokens in points order. The remainder of each
   * point has no model records. Absent on older servers and before model tracking. */
  modelStack?: Array<{ model: string; totalTokens: number; tokens: number[] }>;
  totalTokens: number;
  /** What the period's tokens would cost at API prices (`~$1,791`), and what API keys were billed. */
  apiEquivalentCostUsd: number;
  billedCostUsd: number;
  /** PCs that sent tokens in the period and never any model days: their collector predates #252. */
  devicesWithoutModels: number;
  /** The same length just before (the month before, for lastMonth); null when recording began after it started. */
  previousTotalTokens: number | null;
  accounts: DashboardAccount[];
  /** Every model, most first; the screen cuts the list. */
  models: DashboardModel[];
}

export interface DashboardResponse {
  generatedAt: number;
  /** Today's local date. */
  today: string;
  /** The first local date anything was recorded, null before the first reading. */
  since: string | null;
  /** The first local date with tokens by model (#252), null before any. */
  modelsSince: string | null;
  /** PCs that sent tokens in the last 35 days; `models`: its collector sends model days. */
  devices: Array<{ deviceId: string; deviceName?: string; models: boolean }>;
  periods: Record<DashboardPeriodName, DashboardPeriod>;
}

export interface BuildDashboardOptions extends TimezoneOptions {
  nowMs: number;
  /** Where the stored hours begin (server retention hourlyCutoff): older buckets are days and months. */
  hoursFromMs: number;
  deviceNames?: Map<string, string>;
}

const sourceOf = (r: { deviceId: string; providerId: string; sourceType: string; accountKey?: string }) =>
  `${r.deviceId}\n${r.providerId}\n${r.sourceType}\n${r.accountKey ?? DEFAULT_ACCOUNT_KEY}`;

function monthShift(month: string, n: number): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
}

function datesOf(month: string): string[] {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return Array.from({ length: last }, (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`);
}

/** The period's model totals are authoritative. Round each point's cumulative
 * boundaries in model ID order before grouping, so a different period ranking
 * never changes a day's counts. Missing history stays out of the model shares. */
function modelStack(period: DashboardPeriod, points: Map<string, number>[]): DashboardPeriod['modelStack'] {
  const totals = new Map<string, number>();
  const rounded = points.map((point) => {
    let sum = 0;
    const values = new Map<string, number>();
    for (const [model, n] of [...point].sort(([a], [b]) => a.localeCompare(b))) {
      const start = Math.round(sum);
      sum += n;
      const count = Math.round(sum) - start;
      if (!count) continue;
      values.set(model, count);
      totals.set(model, (totals.get(model) ?? 0) + count);
    }
    return values;
  });

  // A fractional model on the first or last local day can round to a token
  // even if its own period total rounds to zero. Only then use the allocated
  // totals for this legend, so no tracked token becomes "no model data".
  const ids = new Set(period.models.map((m) => m.model));
  const models = [...totals.keys()].every((model) => ids.has(model)) ? period.models : [...totals]
    .map(([model, totalTokens]) => ({ model, totalTokens, byGroup: {} }))
    .sort((a, b) => b.totalTokens - a.totalTokens);
  const columns = dashboardModelRows({ ...period, models }).map((row) => ({ ...row, tokens: Array<number>(points.length).fill(0) }));
  if (!columns.length) return undefined;
  const byName = new Map(columns.map((column) => [column.model, column]));
  rounded.forEach((point, i) => {
    for (const [model, n] of point) {
      const column = byName.get(model) ?? byName.get(OTHER_MODELS)!;
      column.tokens[i] += n;
    }
  });
  return columns;
}

/**
 * The web dashboard's 사용 기록 (#254), every period at once so switching never waits.
 *
 * Totals are the summary's: stored hours (days and months past them), one key per real account
 * (oneKeyPerLocalLog, poolUnattributedLogs), split into the viewer's local days. Models are kept per
 * UTC day (35 days, then months), so each stored hour takes its UTC day's model mix (its month's,
 * past the hours); what a day's hours hold beyond its model days goes to `model: null`, and so does a
 * history day (the backfill sends no models), which takes no share of a real month's. Models thus
 * always add up to the totals, and only a local day that straddles two UTC days mixes their models.
 */
export function buildDashboard(
  records: StoredDeviceSnapshot[],
  buckets: StoredHourlyBucketRecord[],
  modelRows: StoredModelTokens[],
  options: BuildDashboardOptions,
): DashboardResponse {
  const tz: TimezoneOptions = { timezone: options.timezone, tzOffsetMinutes: options.tzOffsetMinutes };

  // 1. Each stored hour carries its UTC day's model mix; past the hours, its month's (model days
  // roll into months with them), unless that day's model days are still there (the cron not run yet).
  const modelsAt = new Map<string, Map<string, number>>();
  for (const m of modelRows) {
    const at = `${sourceOf(m)}\n${m.period}`;
    const models = modelsAt.get(at) ?? new Map<string, number>();
    // One model whatever effort it ran at (#297).
    const model = modelBaseId(m.model);
    modelsAt.set(at, models.set(model, (models.get(model) ?? 0) + m.totalTokens));
  }
  const periodOf = (b: StoredHourlyBucketRecord) => {
    const day = new Date(b.bucket.hourStartMs).toISOString().slice(0, 10);
    return b.bucket.hourStartMs >= options.hoursFromMs || modelsAt.has(`${sourceOf(b)}\n${day}`) ? day : day.slice(0, 7);
  };
  // A history day's models were never recorded (null below): only real tokens share a period's models.
  const real = buckets.filter((b) => !b.history);
  const hoursAt = new Map<string, number>();
  for (const b of real) {
    const at = `${sourceOf(b)}\n${periodOf(b)}`;
    hoursAt.set(at, (hoursAt.get(at) ?? 0) + b.bucket.totalTokens);
  }
  // Keyed by the bucket object: the account-key passes below copy records but keep their bucket.
  const mix = new Map<HourlyTokenBucket, Array<[string | null, number]>>();
  for (const b of real) {
    const at = `${sourceOf(b)}\n${periodOf(b)}`;
    const models = [...(modelsAt.get(at) ?? [])];
    const hours = hoursAt.get(at) ?? 0;
    const named = models.reduce((n, [, t]) => n + t, 0);
    const whole = Math.max(hours, named);
    if (whole === 0) continue;
    const shares: Array<[string | null, number]> = models.map(([model, t]) => [model, t / whole]);
    if (hours > named) shares.push([null, (hours - named) / whole]);
    mix.set(b.bucket, shares);
  }

  // 2. One key per real account, as the summary counts; then per local date.
  const once = oneKeyPerLocalLog(records, buckets);
  const keyed = poolUnattributedLogs(once.records, once.buckets);
  const accountOf = (group: string, key?: string) => `${group}\n${key ?? ''}`;
  type Day = {
    total: number;
    api: number;
    billed: number;
    devices: Set<string>;
    accounts: Map<string, number>;
    models: Map<string | null, Map<string, number>>;
  };
  const days = new Map<string, Day>();
  const since = new Map<string, string>();
  let modelsSince: string | null = null;
  for (const b of countedOnce(keyed.buckets)) {
    const date = formatLocalDateKey(b.bucket.hourStartMs, tz);
    const day = days.get(date) ?? { total: 0, api: 0, billed: 0, devices: new Set(), accounts: new Map(), models: new Map() };
    days.set(date, day);
    const tokens = b.bucket.totalTokens;
    const account = accountOf(b.providerGroup, b.accountKey);
    day.total += tokens;
    if (b.bucket.costBasis === 'billed') day.billed += b.bucket.estimatedCostUsd ?? 0;
    else day.api += b.bucket.estimatedCostUsd ?? 0;
    if (b.sourceType === 'cli') day.devices.add(b.deviceId);
    day.accounts.set(account, (day.accounts.get(account) ?? 0) + tokens);
    for (const [model, share] of mix.get(b.bucket) ?? [[null, 1] as [null, number]]) {
      const groups = day.models.get(model) ?? new Map<string, number>();
      day.models.set(model, groups.set(b.providerGroup, (groups.get(b.providerGroup) ?? 0) + tokens * share));
      if (model !== null && tokens * share > 0 && (modelsSince === null || date < modelsSince)) modelsSince = date;
    }
    // shortcut: past 13 months a stored month reads as its 15th; exact once a first day is kept apart.
    const first = since.get(account);
    if (first === undefined || date < first) since.set(account, date);
  }

  // Names, plan and label of each account card: its newest snapshot that says.
  const cards = new Map<string, Omit<DashboardAccount, 'totalTokens' | 'since'>>();
  for (const { snapshot: s } of [...keyed.records].sort((a, b) => b.snapshot.updatedAt - a.snapshot.updatedAt)) {
    const group = resolveProviderGroup(s.providerId, s.providerGroup);
    const id = accountOf(group, s.accountKey);
    const card = cards.get(id) ?? { providerGroup: group, ...(s.accountKey ? { accountKey: s.accountKey } : {}), displayName: s.displayName };
    cards.set(id, {
      ...card,
      ...((card.accountLabel ?? s.accountLabel) ? { accountLabel: card.accountLabel ?? s.accountLabel } : {}),
      ...((card.planLabel ?? s.planLabel) ? { planLabel: card.planLabel ?? s.planLabel } : {}),
    });
  }

  // 3. The periods, in local dates.
  const todayStart = getLocalDayStartMs(options.nowMs, tz);
  const dateBack = (n: number) => formatLocalDateKey(todayStart - n * DAY_MS + 12 * HOUR_MS, tz);
  const lastDates = (skip: number, count: number) => Array.from({ length: count }, (_, i) => dateBack(skip + count - 1 - i));
  const today = dateBack(0);
  const month = today.slice(0, 7);
  const lastMonths = (skip: number, count: number) => Array.from({ length: count }, (_, i) => monthShift(month, -(skip + count - 1 - i)));
  const firstDate = [...since.values()].sort()[0] ?? null;

  const modelDevices = new Set(modelRows.map((m) => m.deviceId));
  const period = (grain: 'day' | 'month', keys: string[], previous: string[]): DashboardPeriod => {
    const keyOf = (date: string) => (grain === 'day' ? date : date.slice(0, 7));
    const points = new Map(keys.map((k) => [k, { total: null as number | null, models: new Map<string, number>() }]));
    const inPrevious = new Set(previous);
    const accounts = new Map<string, number>();
    const models = new Map<string | null, Map<string, number>>();
    let total = 0;
    let api = 0;
    let billed = 0;
    const devices = new Set<string>();
    let previousTotal = 0;
    for (const [date, day] of days) {
      const point = points.get(keyOf(date));
      if (!point) {
        if (inPrevious.has(keyOf(date))) previousTotal += day.total;
        continue;
      }
      point.total = (point.total ?? 0) + day.total;
      total += day.total;
      api += day.api;
      billed += day.billed;
      for (const d of day.devices) devices.add(d);
      for (const [id, t] of day.accounts) accounts.set(id, (accounts.get(id) ?? 0) + t);
      for (const [model, groups] of day.models) {
        const into = models.get(model) ?? new Map<string, number>();
        models.set(model, into);
        for (const [group, t] of groups) {
          into.set(group, (into.get(group) ?? 0) + t);
          if (model !== null) point.models.set(model, (point.models.get(model) ?? 0) + t);
        }
      }
    }
    const firstPrevious = grain === 'day' ? previous[0]! : `${previous[0]}-01`;
    const result: DashboardPeriod = {
      grain,
      from: grain === 'day' ? keys[0]! : `${keys[0]}-01`,
      to: grain === 'day' ? keys[keys.length - 1]! : today,
      points: keys.map((date) => {
        const p = points.get(date)!;
        const topModels = [...p.models]
          .map(([model, t]) => ({ model, totalTokens: Math.round(t) }))
          .filter((m) => m.totalTokens > 0)
          .sort((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model))
          .slice(0, 2);
        return { date, totalTokens: p.total, topModels };
      }),
      totalTokens: total,
      apiEquivalentCostUsd: Number(api.toFixed(4)),
      billedCostUsd: Number(billed.toFixed(4)),
      devicesWithoutModels: [...devices].filter((d) => !modelDevices.has(d)).length,
      previousTotalTokens: firstDate !== null && firstDate <= firstPrevious ? previousTotal : null,
      accounts: [...since]
        .map(([id, first]) => {
          const [group, key] = id.split('\n') as [string, string];
          const card = cards.get(id) ?? { providerGroup: group, ...(key ? { accountKey: key } : {}), displayName: group };
          return { ...card, totalTokens: accounts.get(id) ?? 0, since: first };
        })
        .sort((a, b) => b.totalTokens - a.totalTokens || a.since.localeCompare(b.since)),
      models: [...models]
        .map(([model, groups]) => {
          const byGroup = Object.fromEntries([...groups].map(([g, t]) => [g, Math.round(t)] as const).filter(([, t]) => t > 0));
          return { model, totalTokens: Math.round([...groups.values()].reduce((n, t) => n + t, 0)), byGroup };
        })
        .filter((m) => m.totalTokens > 0)
        .sort((a, b) => b.totalTokens - a.totalTokens),
    };
    const stack = modelStack(result, [...points.values()].map((p) => p.models));
    if (stack) result.modelStack = stack;
    return result;
  };

  const previousMonth = monthShift(month, -1);
  const tokenDevices = new Set(
    buckets.filter((b) => b.sourceType === 'cli' && b.bucket.hourStartMs >= options.hoursFromMs).map((b) => b.deviceId),
  );
  return {
    generatedAt: options.nowMs,
    today,
    since: firstDate,
    modelsSince,
    devices: [...tokenDevices].sort().map((deviceId) => {
      const deviceName = options.deviceNames?.get(deviceId);
      return { deviceId, ...(deviceName ? { deviceName } : {}), models: modelDevices.has(deviceId) };
    }),
    periods: {
      '7d': period('day', lastDates(0, 7), lastDates(7, 7)),
      '30d': period('day', lastDates(0, 30), lastDates(30, 30)),
      lastMonth: period('day', datesOf(previousMonth), datesOf(monthShift(month, -2))),
      '12m': period('month', lastMonths(0, 12), lastMonths(12, 12)),
    },
  };
}
