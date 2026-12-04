/**
 * Where a connected PC stands, the same four ways on the web and in the app: 연결됐어요 (nothing
 * from it yet), 마지막 갱신 n분 전, 30분 넘게 새 기록이 없어요, and 아직 AI 도구 기록을 찾지 못했어요
 * (#293: it was heard from, but no usage ever came from it, so "is it on" is not the question).
 *
 * A PC that is on is heard from even when no AI tool runs: its limits round every 10 minutes pushes
 * at least every 15 (cli `ALIVE_EVERY_MS`), and the server notes a token's use at most every 10
 * minutes. So a PC that is on stays under 30 minutes, and one past it is off, asleep or stopped.
 */
export const PC_QUIET_AFTER_MS = 30 * 60_000;

/**
 * `waiting`: connected, no usage from it yet. `live`: heard from within 30 minutes. `quiet`: not for
 * longer. `empty`: it reached the server, yet more than 30 minutes on no usage ever came (no AI tool's
 * records found on it).
 */
export type PcLinkState = 'waiting' | 'live' | 'quiet' | 'empty';

/** A computer's ingest token as `GET /v1/tokens/ingest` lists it. */
export interface PcLinkInput {
  createdAt: number;
  lastUsedAt: number | null;
  /** What it has sent so far; absent until it sends. */
  sends?: { tokens: boolean; limits: boolean };
}

export function pcLinkState(pc: PcLinkInput, nowMs: number): PcLinkState {
  const usage = Boolean(pc.sends?.tokens || pc.sends?.limits);
  if (nowMs - (pc.lastUsedAt ?? pc.createdAt) > PC_QUIET_AFTER_MS) return usage || pc.lastUsedAt === null ? 'quiet' : 'empty';
  return usage ? 'live' : 'waiting';
}

/** The PC that speaks for all of them in one line: the best state, then the one heard from last. `null` with none. */
export function leadingPc<T extends PcLinkInput>(pcs: readonly T[], nowMs: number): { pc: T; state: PcLinkState } | null {
  const rank: Record<PcLinkState, number> = { live: 0, waiting: 1, quiet: 2, empty: 3 };
  const heard = (pc: T) => pc.lastUsedAt ?? pc.createdAt;
  return pcs
    .map((pc) => ({ pc, state: pcLinkState(pc, nowMs) }))
    .reduce<{ pc: T; state: PcLinkState } | null>(
      (best, next) => (!best || rank[next.state] < rank[best.state] || (rank[next.state] === rank[best.state] && heard(next.pc) > heard(best.pc)) ? next : best),
      null,
    );
}

/**
 * Every connected PC gone quiet after sending (none live or just connected): the one heard from last
 * and since when, for the dashboard's one line that says so once (#291). `null` otherwise, and for a
 * PC where no tool was ever found (`empty`, said on its own row instead).
 */
export function quietPc<T extends PcLinkInput>(pcs: readonly T[], nowMs: number): { pc: T; since: number } | null {
  const lead = leadingPc(pcs, nowMs);
  return lead?.state === 'quiet' && lead.pc.lastUsedAt !== null ? { pc: lead.pc, since: lead.pc.lastUsedAt } : null;
}
