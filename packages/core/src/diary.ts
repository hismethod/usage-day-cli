import type { StoredHourlyBucketRecord } from './aggregation.js';

// 'Today in Words' (오늘의 한 줄), the phone's one-sentence widget. The server picks the scene from the
// hours it already read for the summary and sends only its number; the sentences live with the widgets.
// A day without a scene says its amount instead (`diaryBase`), which a phone works out by itself.

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Today and the 31 days before it: the local days a 30-day summary has read in full. */
const WINDOW_DAYS = 32;

// What an amount is set beside, all from 100 tokens being about 75 English words: a novel of 75,000
// words, an hour of reading in silence (238 words a minute), of reading aloud (183), of a finished
// audiobook (9,300 words). A year is 366 days, so a sentence never says more than it takes.
const BOOK = 100_000;
const SILENT = 19_040;
const ALOUD = 14_640;
const AUDIO = 12_400;
const DAY = 24;
const WEEK = 7 * DAY;
const YEAR = 366 * DAY;
/** Tokens in one of what each sentence counts. */
const PER: Record<string, number> = {
  V1: ALOUD,
  V3: AUDIO,
  K0: BOOK,
  K1: AUDIO,
  K2: SILENT,
  K3: 2 * SILENT,
  M0: BOOK,
  M1: DAY * ALOUD,
  M2: WEEK * AUDIO,
  M3: 2 * DAY * SILENT,
  H0: 366 * BOOK,
  H1: WEEK * AUDIO,
  H1y: YEAR * AUDIO,
  H2: 10 * DAY * SILENT,
  H3: WEEK * ALOUD,
  H3y: YEAR * ALOUD,
  B0: YEAR * AUDIO,
  B1: YEAR * SILENT,
  B2: 100 * DAY * SILENT,
  B3: YEAR * ALOUD,
};

const DAWN = 0;
const MORNING = 1;
const NOON = 2;
const EVENING = 3;
/** Which quarter of the day an hour is in. */
export const diarySlot = (hour: number): number => Math.floor(hour / 6);

export interface Diary {
  /** When the tokens were last heard of (epoch ms). */
  at: number;
  /** Minutes east of UTC of the zone the day was cut in. A phone elsewhere has another day, and another clock. */
  offset: number;
  /** `E01`-`E60`, or `Z0`-`Z10` while today is 0. Absent: nothing stands out, say the amount. */
  id?: string;
  /** The number the scene's sentence says. */
  n?: number;
}

interface Day {
  /**
   * False when its hours say nothing about the clock: an API key's day total, a day sent after the
   * fact, a zone off the hour, a clock change, an hour yet to come. Its total still counts.
   */
  clock: boolean;
  /** Tokens by local hour; `sent`, `got` and `cached` split them, `by` files them by service. */
  all: number[];
  sent: number[];
  got: number[];
  cached: number[];
  by: Map<string, number[]>;
}

const hours = () => new Array<number>(24).fill(0);
const newDay = (clock: boolean): Day => ({ clock, all: hours(), sent: hours(), got: hours(), cached: hours(), by: new Map() });

const sum = (list: number[], from = 0, to = 24) => {
  let total = 0;
  for (let i = from; i < to; i += 1) total += list[i]!;
  return total;
};

/** A day as it stood when `h` came: the hours before it. */
const until = (day: Day, h: number): Day => {
  const cut = (list: number[]) => list.map((v, i) => (i < h ? v : 0));
  return { clock: day.clock, all: cut(day.all), sent: cut(day.sent), got: cut(day.got), cached: cut(day.cached), by: new Map([...day.by].map(([g, v]) => [g, cut(v)])) };
};

// What is not known is NaN, so every comparison with it fails and its scene is not told.
const span = (day: Day, from: number, to: number) => (day.clock ? sum(day.all, from, to) : NaN);
const firstHour = (day: Day) => {
  const i = day.all.findIndex((v) => v > 0);
  return day.clock && i >= 0 ? i : NaN;
};
/** The day's biggest hour, when one alone leads and it is over. */
const peakHour = (day: Day, over = 24) => {
  const max = Math.max(...day.all);
  const i = day.all.indexOf(max);
  return day.clock && max > 0 && i < over && i === day.all.lastIndexOf(max) ? i : NaN;
};
const services = (day: Day, from = 0, to = 24): Map<string, number> =>
  new Map(
    (day.clock || to - from === 24 ? [...day.by] : [])
      .map(([group, list]) => [group, sum(list, from, to)] as const)
      .filter(([, tokens]) => tokens > 0),
  );
/** The one service used, if only one was. */
const onlyService = (day: Day, from = 0, to = 24) => {
  const used = services(day, from, to);
  return used.size === 1 ? [...used.keys()][0] : undefined;
};
const quarter = (slot: number) => [slot * 6, slot * 6 + 6] as const;

const range = (from: number, to: number) => Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);
/** The smaller middle one of an even count. */
const middle = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)] ?? NaN;
/** What is usual takes five days to say. */
const usual = (values: number[]) => {
  const known = values.filter((v) => !Number.isNaN(v));
  return known.length >= 5 ? middle(known) : NaN;
};
/** `lo`-`hi` percent of a whole, in whole numbers. Nothing is a share of an empty day. */
const share = (part: number, whole: number, lo: number, hi = Infinity) => whole > 0 && part * 100 >= whole * lo && part * 100 <= whole * hi;

interface Reading {
  /** The hour being told, `h`: those before it are over. */
  h: number;
  /** 0 Sunday to 6 Saturday, and the day of the month. */
  weekday: number;
  date: number;
  lastDate: boolean;
  /** The day so far: its total, its four quarters, its first hour, its biggest hour's tokens and time. */
  today: Day;
  T: number;
  B: number;
  A: number;
  L: number;
  E: number;
  F: number;
  P: number;
  p: number;
  /** A finished hour, 1 for the last one. */
  last: (back: number) => number;
  /** A whole day some days before, and its total. */
  day: (back: number) => Day;
  d: (back: number) => number;
  /** The usual day of the last 14 that had any use. */
  M: number;
}

const UNKNOWN_DAY = newDay(false);

function readingOf(days: Day[], ref: number, D: number, h: number): Reading {
  const today = ref === 0 ? days[0]! : until(days[ref]!, h);
  const day = (back: number) => days[ref + back] ?? UNKNOWN_DAY;
  const d = (back: number) => (days[ref + back] ? sum(days[ref + back]!.all) : NaN);
  const date = new Date(D * DAY_MS);
  return {
    h,
    weekday: date.getUTCDay(),
    date: date.getUTCDate(),
    lastDate: new Date((D + 1) * DAY_MS).getUTCDate() === 1,
    today,
    T: sum(today.all),
    B: span(today, 0, 6),
    A: span(today, 6, 12),
    L: span(today, 12, 18),
    E: span(today, 18, 24),
    F: firstHour(today),
    P: today.clock ? Math.max(...today.all) : NaN,
    p: peakHour(today, h),
    last: (back) => (today.clock ? (today.all[h - back] ?? NaN) : NaN),
    day,
    d,
    M: usual(range(1, 14).map(d).filter((v) => v > 0)),
  };
}

const lately = (x: Reading) => range(1, 7).filter((i) => x.d(i) > 0);
const usedBefore = (x: Reading, back: number) => range(back, WINDOW_DAYS).some((i) => x.d(i) > 0);
const sameWeekday = (x: Reading) => [7, 14, 21].map(x.d);
/** Three finished hours, each up on the last by more. */
const speeding = (x: Reading) => {
  const [a, b, c] = [x.last(3), x.last(2), x.last(1)];
  return a > 0 && a < b && b < c && c - b > b - a;
};
const activeHours = (x: Reading, from = 0, to = 24) => x.today.all.slice(from, to).filter((v) => v > 0).length;
/** Days of this month with any use, today with them. */
const monthDays = (x: Reading) => (x.T > 0 ? 1 : 0) + range(1, x.date - 1).filter((i) => x.d(i) > 0).length;

/**
 * When each scene may be told, the ones to prefer first: rare mornings and evenings, then how the day
 * moved, then what every week has. Leaving one out leaves the rest as they are.
 * E07 (a weekly reset between two uses) and E14 (half the 5-hour limit since the morning) are left out:
 * they need the limit events read on every request, and the rest needs nothing the summary has not read.
 */
const SCENES: Array<[id: string, slot: number, when: (x: Reading) => boolean]> = [
  // By this morning, all of last week.
  ['E48', MORNING, (x) => {
    const sunday = ((x.weekday + 6) % 7) + 1;
    const week = range(sunday, sunday + 6).map(x.d);
    return week.every((v) => v > 0) && x.T >= sum(week, 0, 7) && x.A > 0;
  }],
  // Back on Monday after a weekend off.
  ['E01', MORNING, (x) => x.weekday === 1 && x.d(3) > 0 && x.d(2) === 0 && x.d(1) === 0 && x.A > 0],
  // Saturday mornings do not usually start this early.
  ['E02', MORNING, (x) => x.weekday === 6 && [7, 14, 21].every((i) => firstHour(x.day(i)) >= 12) && x.F >= 6 && x.F < 10],
  // The last month's last day, and the new one's first.
  ['E04', MORNING, (x) => x.date === 1 && x.d(1) > 0 && x.A > 0],
  // The month's first day and its last.
  ['E05', EVENING, (x) => x.lastDate && x.d(x.date - 1) > 0 && x.T > 0 && monthDays(x) >= 8],
  // The month's biggest day, made this evening.
  ['E08', EVENING, (x) => {
    const month = range(1, x.date - 1).map(x.d);
    const best = Math.max(...month);
    return month.filter((v) => v > 0).length >= 10 && x.T > best && x.E > 0 && x.T - x.E <= best;
  }],
  // As much as yesterday, but in the evening and not the morning.
  ['E09', EVENING, (x) => {
    const was = peakHour(x.day(1));
    return (
      share(Math.abs(x.T - x.d(1)), x.d(1), 0, 10) &&
      diarySlot(was) === MORNING && share(x.day(1).all[was]!, x.d(1), 30) &&
      diarySlot(x.p) === EVENING && share(x.P, x.T, 30)
    );
  }],
  // A light morning, then faster by the hour tonight.
  ['E10', EVENING, (x) => x.A > 0 && share(x.A, x.T, 0, 10) && share(x.E, x.T, 60) && x.h >= 21 && speeding(x)],
  // Half in the morning, half tonight.
  ['E11', EVENING, (x) => share(x.A, x.T, 45, 55) && share(x.E, x.T, 45, 55) && x.B === 0 && x.L === 0],
  // Every day for two weeks, since a day off.
  ['E22', MORNING, (x) => x.A > 0 && range(1, 13).every((i) => x.d(i) > 0) && x.d(14) === 0 && usedBefore(x, 15)],
  // More than each of the last three of this weekday, by this morning.
  ['E24', MORNING, (x) => x.A > 0 && sameWeekday(x).every((v) => v > 0 && x.T > v)],
  // The busiest hour later every day: morning, afternoon, evening.
  ['E25', EVENING, (x) => {
    const [before, was] = [peakHour(x.day(2)), peakHour(x.day(1))];
    return diarySlot(before) === MORNING && diarySlot(was) === NOON && diarySlot(x.p) === EVENING && was - before >= 3 && x.p - was >= 3;
  }],
  // More sent this morning, more got back tonight.
  ['E30', EVENING, (x) => {
    const [ai, ao] = [sum(x.today.sent, 6, 12), sum(x.today.got, 6, 12)];
    const [ei, eo] = [sum(x.today.sent, 18, 24), sum(x.today.got, 18, 24)];
    return x.today.clock && ao > 0 && ei > 0 && ai >= 2 * ao && eo >= 2 * ei && share(ai + ao, x.T, 5) && share(ei + eo, x.T, 5);
  }],
  // Twice as much in the hour after 1 a.m.
  ['E38', DAWN, (x) => x.h >= 2 && x.today.clock && x.today.all[0]! > 0 && x.today.all[1]! >= 2 * x.today.all[0]!],
  // The fourth of this weekday in a row to come out the same.
  ['E40', EVENING, (x) => {
    const three = sameWeekday(x);
    return three.every((v) => v > 0) && [...three, x.T].every((v) => share(v, middle(three), 90, 110));
  }],
  // A second service, after days with the one.
  ['E42', MORNING, (x) => {
    const one = onlyService(x.day(lately(x)[0] ?? NaN));
    const now = services(x.today);
    return one !== undefined && lately(x).length >= 5 && lately(x).every((i) => onlyService(x.day(i)) === one) && now.size === 2 && now.has(one);
  }],
  // On both sides of midnight.
  ['E49', DAWN, (x) => x.h < 2 && x.day(1).clock && x.day(1).all[23]! > 0 && x.today.clock && x.today.all[0]! > 0],
  // Dawn, daytime and night.
  ['E57', EVENING, (x) => x.F <= 2 && x.A > 0 && x.L > 0 && span(x.today, 21, 24) > 0],
  // Billions, a little at a time.
  ['E60', EVENING, (x) => x.T >= 1_000_000_000 && x.A > 0 && x.L > 0 && x.E > 0 && x.P * 100 < x.T * 15 && activeHours(x) >= 8],

  // Back after a few days.
  ['E06', MORNING, (x) => {
    const off = range(1, 15).findIndex((i) => x.d(i) !== 0);
    return off >= 2 && x.d(off + 1) > 0 && x.A > 0;
  }],
  // More than all of yesterday, by this morning.
  ['E12', MORNING, (x) => x.d(1) > 0 && x.T > x.d(1) && x.d(1) >= x.M && x.A > 0],
  // A light day after a big one.
  ['E13', EVENING, (x) => x.d(1) >= 2 * x.M && x.T * 4 <= x.M && x.E > 0 && x.h >= 21],
  // One service in the morning, another from noon on.
  ['E15', EVENING, (x) => {
    const [morning, evening] = [onlyService(x.today, 6, 12), onlyService(x.today, 18, 24)];
    return morning !== undefined && evening !== undefined && morning !== evening && onlyService(x.today, 12, 18) === evening;
  }],
  // Morning and evening, nothing between.
  ['E16', EVENING, (x) => x.A > 0 && x.L === 0 && x.E > 0],
  // Over half in one hour tonight.
  ['E17', EVENING, (x) => x.p >= 18 && x.P * 2 > x.T && x.A > 0 && x.L > 0 && x.h >= 21],
  // Faster by the hour this afternoon.
  ['E18', NOON, (x) => x.A > 0 && x.h >= 15 && speeding(x) && x.last(1) >= 2 * x.last(3)],
  // A busy afternoon, then slower by the hour.
  ['E19', EVENING, (x) => {
    const [a, b, c] = [x.last(3), x.last(2), x.last(1)];
    return x.A > 0 && x.L > 0 && x.L * 2 >= x.T && x.h >= 21 && a > b && b > c && c > 0 && a >= 2 * c && x.today.all[x.h]! <= c;
  }],
  // Half before six, and back this morning.
  ['E20', MORNING, (x) => {
    const lastDawn = Math.max(...range(0, 5).filter((i) => x.today.all[i]! > 0));
    const backAt = x.today.all.findIndex((v, i) => i >= 6 && v > 0);
    return x.B > 0 && x.A > 0 && x.B * 2 >= x.T && backAt - lastDawn > 2;
  }],
  // Three times the hour before.
  ['E21', NOON, (x) => x.A > 0 && x.h >= 14 && x.last(2) > 0 && x.last(1) >= 3 * x.last(2) && x.last(1) * 3 >= x.T],
  // Started after noon, and twice that tonight.
  ['E23', EVENING, (x) => x.B === 0 && x.A === 0 && x.L > 0 && x.E >= 2 * x.L && activeHours(x, 18) >= 2],
  // A second service this afternoon.
  ['E26', NOON, (x) => {
    const one = onlyService(x.today, 6, 12);
    const noon = services(x.today, 12, 18);
    return x.B === 0 && one !== undefined && noon.size === 2 && noon.has(one) && [...noon.values()].every((v) => share(v, x.L, 25));
  }],
  // Hours earlier than usual.
  ['E27', MORNING, (x) => x.F >= 6 && usual(lately(x).map((i) => firstHour(x.day(i)))) - x.F >= 4],
  // Spread over three quarters of the day.
  ['E28', EVENING, (x) => x.B === 0 && share(x.P, x.T, 0, 25) && [x.A, x.L, x.E].every((v) => share(v, x.T, 25, 40))],
  // The same first hour as yesterday.
  ['E29', MORNING, (x) => x.F === firstHour(x.day(1)) && x.F >= 6 && x.F <= 9 && x.h > x.F],
  // Mostly cached, unlike most days.
  ['E31', NOON, (x) =>
    x.A > 0 && x.L > 0 && sum(x.today.cached) * 5 > x.T * 4 && usual(lately(x).map((i) => sum(x.day(i).cached) / x.d(i))) <= 0.5],
  // Over twice the usual by this time.
  ['E32', MORNING, (x) => {
    const byNow = usual(lately(x).map((i) => span(x.day(i), 0, x.h)));
    return byNow > 0 && span(x.today, 0, x.h) > 2 * byNow && x.A > 0;
  }],
  // Three quarters of it this morning, a little more tonight.
  ['E33', EVENING, (x) => share(x.A, x.T, 75) && x.L > 0 && x.E > 0 && share(x.E, x.T, 0, 5) && span(x.today, 21, 24) > 0],
  // Nearly yesterday's total, by this afternoon.
  ['E34', NOON, (x) => x.A > 0 && x.L > 0 && x.T < x.d(1) && share(x.T, x.d(1), 95) && span(x.day(1), 18, 24) * 3 > x.d(1)],
  // Two services, even, each ahead in a different part of the day.
  ['E36', EVENING, (x) => {
    const both = services(x.today);
    const ahead = [DAWN, MORNING, NOON, EVENING].flatMap((slot) => {
      const [one, two] = [...services(x.today, ...quarter(slot))].sort((a, b) => b[1] - a[1]);
      return one && one[1] > (two?.[1] ?? 0) ? [one[0]] : [];
    });
    return both.size === 2 && [...both.values()].every((v) => share(v, x.T, 45, 55)) && new Set(ahead).size === 2;
  }],
  // Earlier than yesterday, and light.
  ['E39', MORNING, (x) => x.F >= 6 && x.T * 10 <= x.M && firstHour(x.day(1)) >= 12],
  // A day off, then a lighter start.
  ['E41', MORNING, (x) => x.d(1) === 0 && x.d(2) > 0 && x.T > 0 && x.T * 4 <= x.d(2)],
  // Monday over the whole weekend.
  ['E44', EVENING, (x) => x.weekday === 1 && x.d(1) > 0 && x.d(2) > 0 && x.T > x.d(1) + x.d(2)],
  // Doubled, twice in a row.
  ['E45', EVENING, (x) => x.weekday >= 2 && x.d(2) > 0 && 2 * x.d(2) < x.d(1) && 2 * x.d(1) < x.T],
  // A light Saturday after five weekdays.
  ['E46', EVENING, (x) => x.weekday === 6 && x.T > 0 && range(1, 5).every((i) => x.d(i) > 0 && x.T * 5 <= x.d(i))],
  // The same service and the same amount as yesterday.
  ['E47', EVENING, (x) => {
    const one = onlyService(x.today);
    return one !== undefined && one === onlyService(x.day(1)) && share(Math.abs(x.T - x.d(1)), x.d(1), 0, 1);
  }],
  // The month's first of this weekday, at half of last week's.
  ['E50', NOON, (x) => x.date <= 7 && x.T > 0 && share(x.T, x.d(7), 49, 51)],
  // The same one service, three days in a row.
  ['E51', MORNING, (x) => {
    const one = onlyService(x.today);
    return one !== undefined && one === onlyService(x.day(1)) && one === onlyService(x.day(2)) && x.d(3) === 0 && usedBefore(x, 4);
  }],
  // Back on the weekday skipped last week.
  ['E52', EVENING, (x) => x.T > 0 && x.d(7) === 0 && x.d(14) > 0 && x.d(21) > 0],
  // All of a light day in one hour of the morning.
  ['E53', EVENING, (x) => x.A > 0 && x.A === x.T && x.T < 100_000 && activeHours(x) === 1 && x.h >= 21],
  // Back this evening, a day later.
  ['E54', EVENING, (x) => x.F >= 18 && x.T < 100_000 && x.d(1) === 0 && x.d(2) > 0],
  // Lighter than late last night.
  ['E55', MORNING, (x) => x.F >= 6 && x.F <= 9 && x.T < 100_000 && span(x.day(1), 21, 24) >= 2 * x.T],
  // Years of reading, in one hour.
  ['E56', MORNING, (x) => x.B === 0 && x.p >= 6 && x.P >= YEAR * SILENT && share(x.P, x.T, 60)],
  // Most of it this afternoon, a little tonight.
  ['E58', EVENING, (x) => x.A > 0 && share(x.L, x.T, 60) && diarySlot(x.p) === NOON && x.E > 0 && share(x.E, x.T, 0, 15)],
  // More every hour since the first.
  ['E59', MORNING, (x) => {
    const run = x.today.all.slice(x.F, x.h);
    return x.F >= 6 && run.length >= 3 && run.every((v, i) => i === 0 || v > run[i - 1]!) && run.at(-1)! >= 2 * run[0]!;
  }],

  // Every day of the week, Monday to this evening.
  ['E03', EVENING, (x) => x.weekday === 0 && x.E > 0 && range(1, 6).every((i) => x.d(i) > 0)],
  // Every weekday, by Friday morning.
  ['E43', MORNING, (x) => x.weekday === 5 && x.T > 0 && range(1, 4).every((i) => x.d(i) > 0)],
  // One hour this morning, in books.
  ['E35', MORNING, (x) => x.B === 0 && x.A === x.T && activeHours(x) === 1 && x.p >= 6 && x.P >= 200_000 && x.P < 100_000_000],
  // The first hour, read aloud, takes days. A year of them is too many to picture.
  ['E37', NOON, (x) => x.F >= 12 && x.h > x.F && x.today.all[x.F]! >= DAY * ALOUD && x.today.all[x.F]! < YEAR * ALOUD],
];

/** The number a scene's sentence says. */
const SAYS: Record<string, (x: Reading) => number> = {
  E05: monthDays,
  E29: (x) => x.F,
  E35: (x) => Math.floor(x.P / BOOK),
  E37: (x) => Math.floor(x.today.all[x.F]! / (DAY * ALOUD)),
  E56: (x) => Math.floor(x.P / (YEAR * SILENT)),
  E60: (x) => Math.floor(x.T / 1_000_000_000),
};

/** What to say of a day with nothing used yet. */
function quietScene(x: Reading, slot: number): string {
  const weekend = x.weekday === 0 || x.weekday === 6;
  if (slot === MORNING) return x.d(1) >= 2 * x.M ? 'Z4' : weekend ? 'Z5' : x.weekday === 1 ? 'Z6' : 'Z1';
  if (slot !== EVENING) return `Z${slot}`;
  if (x.d(1) > 0 && x.d(2) > 0 && x.d(3) > 0) return 'Z9';
  if (weekend) return 'Z8';
  if (x.d(1) > 0) return x.d(2) === 0 && usedBefore(x, 3) ? 'Z10' : 'Z7';
  return 'Z3';
}

/**
 * The scene for the day `at` falls in, from hours counted once (`countedOnce`). Nothing but them and
 * `at` goes in, so every request until the next reading gets the same one. A scene that already held
 * at this hour on one of the last three days gives way to the amount; one that held on all three
 * comes back every fourth day.
 */
export function pickDiary(
  records: StoredHourlyBucketRecord[],
  options: { at: number; todayStartMs: number; todayTokens: number; offsetAt: (epochMs: number) => number },
): Diary {
  const { at, offsetAt } = options;
  const read = { at, offset: offsetAt(at) };
  // The day turned after the last reading: the phone says yesterday's.
  if (at < options.todayStartMs) return read;

  // Intl is slow to ask: once a UTC midnight is enough, but for a day the clocks change in.
  const known = new Map<number, number>();
  const midnightOffset = (day: number) => {
    let offset = known.get(day);
    if (offset === undefined) known.set(day, (offset = offsetAt(day * DAY_MS)));
    return offset;
  };
  const offsetOf = (epochMs: number) => {
    const day = Math.floor(epochMs / DAY_MS);
    return midnightOffset(day) === midnightOffset(day + 1) ? midnightOffset(day) : offsetAt(epochMs);
  };
  const localHour = (epochMs: number) => Math.floor((epochMs + offsetOf(epochMs) * 60_000) / HOUR_MS);

  const now = localHour(at);
  const D = Math.floor(now / 24);
  const h = now % 24;
  const days = range(0, WINDOW_DAYS - 1).map((back) => {
    const start = (D - back) * DAY_MS - offsetOf((D - back) * DAY_MS) * 60_000;
    const offset = offsetOf(start);
    return newDay(offset % 60 === 0 && offset === offsetOf(start + DAY_MS));
  });
  for (const { bucket, providerGroup, sourceType, history } of records) {
    // The widget's heat map reads half a year; no local day asked about here starts this early.
    if (bucket.hourStartMs < (D - WINDOW_DAYS) * DAY_MS) continue;
    const hour = localHour(bucket.hourStartMs);
    const back = D - Math.floor(hour / 24);
    const day = days[back];
    if (!day) continue;
    const i = hour % 24;
    if (history || sourceType === 'api_key' || (back === 0 && i > h)) day.clock = false;
    day.all[i]! += bucket.totalTokens;
    day.sent[i]! += bucket.inputTokens;
    day.got[i]! += bucket.outputTokens;
    day.cached[i]! += bucket.cacheTokens ?? 0;
    let service = day.by.get(providerGroup);
    if (!service) day.by.set(providerGroup, (service = hours()));
    service[i]! += bucket.totalTokens;
  }

  const x = readingOf(days, 0, D, h);
  // The hours do not add up to the total on screen: tell no story from them.
  if (x.T !== options.todayTokens) return read;
  const slot = diarySlot(h);
  if (x.T === 0) return { ...read, id: quietScene(x, slot) };

  const told = (reading: Reading) => SCENES.filter(([, when, holds]) => when === slot && holds(reading)).map(([id]) => id);
  const before = [1, 2, 3].filter((back) => days[back]!.clock).map((back) => told(readingOf(days, back, D - back, h)));
  const times = (id: string) => before.filter((ids) => ids.includes(id)).length;
  const scenes = told(x);
  const id = scenes.find((s) => times(s) === 0) ?? scenes.find((s) => times(s) === 3 && D % 4 === Number(s.slice(1)) % 4);
  return { ...read, ...(id ? { id, ...(SAYS[id] ? { n: SAYS[id](x) } : {}) } : {}) };
}

/**
 * The sentence for an amount alone: by its size, one of four in turn (`day` is the local date's number,
 * 1970-01-01 being 0). The widgets carry the same table (Today.swift, Today.kt) to draw without a server.
 */
export function diaryBase(tokens: number, day: number, slot: number): { id: string; n?: number } {
  if (tokens <= 0) return { id: `Z${slot}` };
  if (tokens < 244) return { id: slot === EVENING ? 'U2' : `U${day % 2}` };
  // Minutes, to the nearest one.
  if (tokens < ALOUD) {
    return slot === EVENING && tokens >= 414
      ? { id: 'V2', n: Math.floor((tokens * 60 + AUDIO / 2) / AUDIO) }
      : { id: 'V0', n: Math.floor((tokens + 122) / 244) };
  }
  const size = tokens < 100_000 ? 'V' : tokens < 10_000_000 ? 'K' : tokens < 100_000_000 ? 'M' : tokens < 1_000_000_000 ? 'H' : 'B';
  let id = size === 'V' ? (slot === EVENING ? 'V3' : 'V1') : `${size}${(day + slot) % 4}`;
  // A year or more in weeks is too many to picture.
  if (tokens >= (PER[`${id}y`] ?? Infinity)) id += 'y';
  let n = Math.floor(tokens / PER[id]!);
  // So is a thousand of anything but years, and past a thousand years it stops counting.
  if (size === 'B' && n >= 1_000) {
    id = 'B1';
    n = Math.min(Math.floor(tokens / PER.B1!), 1_001);
  }
  return { id, n };
}
