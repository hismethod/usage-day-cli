import fs from 'node:fs';
import path from 'node:path';
import { AGY_READ_EVERY_MS, AGY_STATUSES, agyCandidates, readAgyState, writeAgyState, type LimitsMemo } from '@ai-usage-widget/collectors-local';
import { syncTarget } from './sync-state.js';

export interface AskAgySwitchDeps {
  /** The site's base address (`https://usage.day`). */
  base: string;
  token: string | undefined;
  homeDir: string;
  memo: LimitsMemo;
  env: Record<string, string | undefined>;
  nowMs: number;
  fetchImpl?: typeof fetch;
}

/** Antigravity is used here: its app or agy keeps its records in this folder. */
const usesAntigravity = (homeDir: string): boolean => ['antigravity', 'antigravity-cli'].some((app) => fs.existsSync(path.join(homeDir, '.gemini', app, 'brain')));

/**
 * Asks the server, just before a read of agy would be due, whether its owner still has it on (#257,
 * review B1: turned off on the web, no run after), and says how the last read went (shown on the
 * web, review S8), only when that changed since the server last heard it (review N6) through this link:
 * a PC connected again has a new token that has heard nothing. Only a PC with agy, or with Antigravity's
 * app alone (the web then says how to add agy), at most every AGY_READ_EVERY_MS. The answer is kept in
 * memory for this round and on disk; no answer (offline, an older server, a 200 that is not ours) confirms
 * nothing, so agy does not run: never "no answer means on". A 404 is an older server or the switch
 * off for everyone (`antigravity-direct` on /admin): off.
 */
export async function askAgySwitch(deps: AskAgySwitchDeps): Promise<void> {
  if (!deps.token || (agyCandidates(deps.homeDir, deps.env).length === 0 && !usesAntigravity(deps.homeDir))) return;
  const state = readAgyState(deps.homeDir);
  if (deps.nowMs - (state.lastRunAt ?? 0) < AGY_READ_EVERY_MS || deps.nowMs - (state.askedAt ?? 0) < AGY_READ_EVERY_MS) return;
  writeAgyState(deps.homeDir, { ...state, askedAt: deps.nowMs });
  const to = syncTarget(deps.base, deps.token);
  const heard = state.reported?.to === to ? state.reported : undefined;
  const news = state.status && AGY_STATUSES.includes(state.status.status) && (state.status.status !== heard?.status || state.status.at !== heard.at);
  const status = news ? `?status=${state.status!.status}` : '';
  let since: number | null = null;
  try {
    const res = await (deps.fetchImpl ?? fetch)(`${deps.base}/v1/device/antigravity-direct${status}`, {
      headers: { authorization: `Bearer ${deps.token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 404) since = 0;
    else if (res.ok) {
      const body = (await res.json()) as { on?: unknown; since?: unknown };
      since = body.on === true && typeof body.since === 'number' && body.since > 0 ? body.since : 0;
      if (news) writeAgyState(deps.homeDir, { ...readAgyState(deps.homeDir), reported: { ...state.status!, to } });
    }
  } catch {
    // Offline, or not JSON: nothing confirmed.
  }
  if (since === null) {
    delete deps.memo.agy;
    return;
  }
  deps.memo.agy = { since, confirmedAt: deps.nowMs };
  writeAgyState(deps.homeDir, { ...readAgyState(deps.homeDir), switch: { since, at: deps.nowMs } });
}
