/**
 * When a 5-hour limit looks used up (Product A안 1단계, 2026-12-04): the server only records it, nothing
 * is pushed, and /admin reads how often it came true before anyone decides to sell it.
 *
 * The slope runs from a basis point to the newest reading. The basis is the first reading of a cycle;
 * once it is older than `basisMaxMs` it slides along that line to `basisMinMs` before the reading, so
 * after the first 20 minutes the slope always covers the last 20–30 minutes. Only the basis is stored
 * (two columns on the limit's alert_state row, written when that row is written anyway).
 */

const MINUTE = 60_000;

export const LIMIT_FORECAST = {
  /** A forecast needs a basis this old: 20 minutes of readings, not one burst between two of them. */
  basisMinMs: 20 * MINUTE,
  /** Past this the basis slides to `basisMinMs` before the reading, keeping the slope's span at 20–30 minutes. */
  basisMaxMs: 30 * MINUTE,
  /** How far ahead it must be: an alert 30–50 minutes early is the point; later than that is noise, sooner is the 95% alert. */
  leadMinMs: 30 * MINUTE,
  leadMaxMs: 50 * MINUTE,
  /** A reading older than this says nothing about now (the Pro alerts' rule). */
  freshMs: 60 * MINUTE,
  /** The time is told to the ten minutes (`3:40쯤`). */
  roundMs: 10 * MINUTE,
} as const;

export interface ForecastPoint {
  percent: number;
  at: number;
}

export interface ForecastReading {
  usedPercent: number;
  resetsAt: number | null;
  /** When it was read (the snapshot's updatedAt). */
  at: number;
}

/** The 5-hour limits: `session_5h`, and the ones a service names by model (`Claude and GPT 5h`). */
export const isFiveHourLimit = (w: { key: string; label: string }): boolean => /5h$/.test(w.key) || / 5h$/.test(w.label);

/**
 * One reading of a 5-hour limit. `basis` is null when there is none yet or the cycle changed (the caller
 * knows the cycle). Returns the basis to store and, when every condition holds, the forecast time:
 * the reading rose over at least `basisMinMs`, is fresh, the line reaches 100% before the reset, and
 * that is `leadMinMs`–`leadMaxMs` from now.
 */
export function forecastStep(
  basis: ForecastPoint | null,
  reading: ForecastReading,
  nowMs: number,
): { basis: ForecastPoint; fullAt: number | null } {
  const here = { percent: reading.usedPercent, at: reading.at };
  // A drop is a reset (or another account's numbers): start over from here.
  if (!basis || reading.usedPercent < basis.percent) return { basis: here, fullAt: null };
  const age = reading.at - basis.at;
  if (age <= 0) return { basis, fullAt: null };
  const slope = (reading.usedPercent - basis.percent) / age;
  const next = age > LIMIT_FORECAST.basisMaxMs ? { percent: basis.percent + slope * (age - LIMIT_FORECAST.basisMinMs), at: reading.at - LIMIT_FORECAST.basisMinMs } : basis;
  return { basis: next, fullAt: recordedFullAt(projectedFullAt(basis, reading), reading, nowMs) };
}

/**
 * When the line from `basis` through `reading` reaches 100%, unrounded: the reading's own time once it
 * is full; null with under `basisMinMs` of readings, no rise, no reset, or not before the reset. The
 * lock-screen card (#243, server live-activity.ts) judges by this with no lead window.
 */
export function projectedFullAt(basis: ForecastPoint, reading: ForecastReading): number | null {
  if (reading.usedPercent >= 100) return reading.at;
  const age = reading.at - basis.at;
  if (age < LIMIT_FORECAST.basisMinMs || reading.usedPercent <= basis.percent || reading.resetsAt === null) return null;
  const at = reading.at + ((100 - reading.usedPercent) * age) / (reading.usedPercent - basis.percent);
  return at < reading.resetsAt ? at : null;
}

/** One limit of `GET /v1/live-activity/soon`: running out within 50 minutes at its pace, as the lock-screen card judges. */
export interface RunoutWindow {
  /** providerViewKey. */
  account: string;
  key: string;
  fullAt: number;
}

/**
 * When a card says a limit runs out (#337, `7:40쯤 소진`): the server's time for this account's window,
 * told to the ten minutes on whichever side keeps it after now and before the reset. Null when the
 * server named none, or it is used up, past, not live, or no ten minutes fit: the card keeps its reset.
 */
export function runoutAt(
  soon: readonly RunoutWindow[],
  account: string,
  win: { key: string; usedPercent: number; resetsAt: number | null; windowStatus: string },
  now: number,
): number | null {
  const fullAt = soon.find((w) => w.account === account && w.key === win.key)?.fullAt;
  if (fullAt === undefined || win.windowStatus !== 'active' || win.usedPercent >= 100 || fullAt <= now) return null;
  if (win.resetsAt !== null && fullAt >= win.resetsAt) return null;
  const step = LIMIT_FORECAST.roundMs;
  const near = Math.round(fullAt / step) * step;
  const other = near > fullAt ? near - step : near + step;
  return [near, other].find((at) => at > now && (win.resetsAt === null || at < win.resetsAt)) ?? null;
}

/** The record's forecast: a fresh reading, not yet full, 30–50 minutes ahead, told to the ten minutes. */
function recordedFullAt(at: number | null, reading: ForecastReading, nowMs: number): number | null {
  const F = LIMIT_FORECAST;
  if (at === null || reading.usedPercent >= 100 || nowMs - reading.at > F.freshMs) return null;
  const lead = at - nowMs;
  if (lead < F.leadMinMs || lead > F.leadMaxMs) return null;
  return Math.round(at / F.roundMs) * F.roundMs;
}
