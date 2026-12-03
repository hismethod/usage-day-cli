/**
 * Where a connected PC stands, the same three ways on the web and in the app: 연결됐어요 (nothing
 * from it yet), 마지막 갱신 n분 전, and 30분 넘게 새 기록이 없어요.
 *
 * A PC that is on is heard from even when no AI tool runs: its limits round every 10 minutes pushes
 * at least every 15 (cli `ALIVE_EVERY_MS`), and the server notes a token's use at most every 10
 * minutes. So a PC that is on stays under 30 minutes, and one past it is off, asleep or stopped.
 */
export const PC_QUIET_AFTER_MS = 30 * 60_000;

/** `waiting`: connected, no usage from it yet. `live`: heard from within 30 minutes. `quiet`: not for longer. */
export type PcLinkState = 'waiting' | 'live' | 'quiet';

/** A computer's ingest token as `GET /v1/tokens/ingest` lists it. */
export interface PcLinkInput {
  createdAt: number;
  lastUsedAt: number | null;
  /** What it has sent so far; absent until it sends. */
  sends?: { tokens: boolean; limits: boolean };
}

export function pcLinkState(pc: PcLinkInput, nowMs: number): PcLinkState {
  if (nowMs - (pc.lastUsedAt ?? pc.createdAt) > PC_QUIET_AFTER_MS) return 'quiet';
  return pc.sends?.tokens || pc.sends?.limits ? 'live' : 'waiting';
}

/** The PC that speaks for all of them in one line: the best state, then the one heard from last. `null` with none. */
export function leadingPc<T extends PcLinkInput>(pcs: readonly T[], nowMs: number): { pc: T; state: PcLinkState } | null {
  const rank: Record<PcLinkState, number> = { live: 0, waiting: 1, quiet: 2 };
  const heard = (pc: T) => pc.lastUsedAt ?? pc.createdAt;
  return pcs
    .map((pc) => ({ pc, state: pcLinkState(pc, nowMs) }))
    .reduce<{ pc: T; state: PcLinkState } | null>(
      (best, next) => (!best || rank[next.state] < rank[best.state] || (rank[next.state] === rank[best.state] && heard(next.pc) > heard(best.pc)) ? next : best),
      null,
    );
}
