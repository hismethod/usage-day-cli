/**
 * 리더보드 (docs/design/pro 6장, 7-leaderboard-join.md): the periods it ranks, and the example board the
 * web page and the app show before it opens. The example's names and numbers are invented, never real
 * people; the viewer's own last week or month goes in among them, and only that row is real.
 */
export type LeaderboardKind = 'week' | 'month';

export interface LeaderboardPeriod {
  key: string;
  kind: LeaderboardKind;
  /** Inclusive start, exclusive end, UTC. */
  start: number;
  end: number;
}

const DAY = 86_400_000;

/** The last week (Monday 00:00 to Monday 00:00 UTC) or month (UTC) that has ended. */
export function lastFinishedPeriod(kind: LeaderboardKind, nowMs: number): LeaderboardPeriod {
  const d = new Date(nowMs);
  if (kind === 'month') {
    const end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
    const s = new Date(end - DAY);
    const start = Date.UTC(s.getUTCFullYear(), s.getUTCMonth(), 1);
    return { key: `m${s.toISOString().slice(0, 7)}`, kind, start, end };
  }
  const today = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const end = today - ((d.getUTCDay() + 6) % 7) * DAY;
  const start = end - 7 * DAY;
  return { key: `w${new Date(start).toISOString().slice(0, 10)}`, kind, start, end };
}

/** The week in progress (this Monday 00:00 UTC to the next): `이번 주`, counted as it goes. */
export function currentWeek(nowMs: number): LeaderboardPeriod {
  const start = lastFinishedPeriod('week', nowMs).end;
  return { key: `n${new Date(start).toISOString().slice(0, 10)}`, kind: 'week', start, end: start + 7 * DAY };
}

/** What a board ranks by: every token (the dashboard's number) or the tokens the AI wrote. */
export type LeaderboardBasis = 'total' | 'output';

export const medianOf = (xs: readonly number[]): number => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

export interface LeaderboardRow {
  rank: number;
  /** `@handle` (GitHub) or a chosen name; null when the owner hid it. */
  name: string | null;
  github: boolean;
  groups: string[];
  tokens: number;
  me?: true;
}

/** A week of the example board, most tokens first. */
const EXAMPLE_WEEK: ReadonlyArray<readonly [string, number, readonly string[]]> = [
  ['@sora-builds', 6.13e9, ['claude', 'chatgpt']],
  ['새벽네시', 4.89e9, ['claude']],
  ['@dohyun-k', 3.72e9, ['claude', 'antigravity', 'chatgpt']],
  ['@moonlit-dev', 3.12e9, ['claude', 'chatgpt', 'antigravity']],
  ['리팩터링중', 2.26e9, ['chatgpt']],
  ['mjlee', 1.84e9, ['claude', 'gemini']],
  ['@haeun-dev', 9.71e8, ['claude']],
  ['점심은코드', 7.35e8, ['chatgpt', 'claude']],
  ['0xjun', 5.08e8, ['claude', 'grok']],
  ['@yuna-park', 3.94e8, ['antigravity', 'gemini']],
  ['조용한커밋', 2.47e8, ['claude']],
  ['taeo', 1.62e8, ['chatgpt']],
  ['@kim-builds', 1.31e8, ['claude']],
  ['밤샘금지', 1.05e8, ['claude', 'chatgpt']],
  ['@leecodes', 8.9e7, ['gemini']],
  ['tokentoken', 6.4e7, ['chatgpt']],
  ['@arin-k', 4.1e7, ['claude']],
  ['한줄씩', 2.2e7, ['antigravity']],
];
/** The example board's chosen names on an English screen (handles stay as they are). */
const EXAMPLE_NAMES_EN: Readonly<Record<string, string>> = {
  새벽네시: 'night-owl',
  리팩터링중: 'refactoring',
  점심은코드: 'lunch.code',
  조용한커밋: 'quiet-commit',
  밤샘금지: 'no-all-nighters',
  한줄씩: 'one-line-a-day',
};
/** A month is four weeks and a bit, each person a little differently. */
const MONTH_FACTOR = [4.3, 4.1, 4.6, 3.9, 4.4];

/**
 * The example board for `kind`, ranked, with the viewer's own total placed where it falls (`me`).
 * A viewer with no tokens in the period has no row.
 */
export function exampleBoard(kind: LeaderboardKind, mine?: Omit<LeaderboardRow, 'rank' | 'me'> | null, lang: 'ko' | 'en' = 'ko'): LeaderboardRow[] {
  const rows: Array<Omit<LeaderboardRow, 'rank'>> = EXAMPLE_WEEK.map(([name, tokens, groups], i) => ({
    name: lang === 'en' ? (EXAMPLE_NAMES_EN[name] ?? name) : name,
    github: name.startsWith('@'),
    groups: [...groups],
    tokens: kind === 'month' ? Math.round(tokens * MONTH_FACTOR[i % MONTH_FACTOR.length]!) : tokens,
  }));
  if (mine && mine.tokens > 0) rows.push({ ...mine, me: true });
  return rows.sort((a, b) => b.tokens - a.tokens).map((r, i) => ({ ...r, rank: i + 1 }));
}
