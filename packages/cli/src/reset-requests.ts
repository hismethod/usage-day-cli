import os from 'node:os';
import { markResetReported, owedResetAttempts, sleepStopwatch, useCodexResetCredit, type LimitsMemo, type ResetCreditDeps, type ResetRequest, type ResetResult } from '@ai-usage-widget/collectors-local';

/** How often a PC holding reset credits asks for uses its owner confirmed on a screen (#246). */
export const RESET_REQUESTS_EVERY_MS = 60_000;

export interface ServeResetDeps {
  /** The site's base address (`https://usage.day`). */
  base: string;
  token: string | undefined;
  homeDir: string;
  memo: LimitsMemo;
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  /** Stands in for spending one (tests). */
  use?: (request: ResetRequest, deps: ResetCreditDeps) => Promise<ResetResult>;
  stderr?: (line: string) => void;
  now?: () => number;
  /** Starts the clock a request is timed on from the moment it is asked for (tests). */
  stopwatch?: () => () => number;
}

/**
 * What an ingest answer says about reset credits: on only while the server says so. A 422 is a server
 * that does not know them (rolled back to before #246): off, so the next sync goes without them.
 */
export function noteResetSwitch(memo: LimitsMemo, status: number, body: { resetCredit?: unknown }): void {
  if (status >= 200 && status < 300) memo.resetCredit = { ...memo.resetCredit, on: body.resetCredit === true };
  else if (status === 422 && memo.resetCredit) memo.resetCredit.on = false;
}

/**
 * One look for uses waiting for this PC, and each one done (at most once per id: core reset-credit.ts).
 * Only while the server says its owner has them on and this PC holds a credit, or still owes an answer,
 * so a PC without credits never asks. `true` when something was spent or tried: limits are read again.
 */
export async function serveResetRequests(deps: ServeResetDeps): Promise<boolean> {
  const credits = deps.memo.resetCredit;
  if (!deps.token || !credits?.on) return false;
  // Read from the attempts file each time: a restart (an update) still owes the server its answers.
  if (!credits.reports?.some((r) => r.available > 0) && owedResetAttempts(deps.homeDir, (deps.now ?? Date.now)()).length === 0) return false;
  const fetchFn = deps.fetchImpl ?? fetch;
  const headers = { authorization: `Bearer ${deps.token}`, accept: 'application/json' };
  // Started before asking: the server handed them out no sooner, so none is spent once it may have closed it.
  const sinceHandedOut = (deps.stopwatch ?? sleepStopwatch)();
  const res = await fetchFn(`${deps.base}/v1/device/reset-requests`, { headers, signal: AbortSignal.timeout(10_000) });
  // The switch went off for this person: stop asking until a sync says otherwise.
  if (res.status === 404) {
    credits.on = false;
    return false;
  }
  if (!res.ok) return false;
  const { requests } = (await res.json()) as { requests?: ResetRequest[] };
  if (!requests?.length) return false;
  for (const request of requests) {
    const result = await (deps.use ?? useCodexResetCredit)(request, { homeDir: deps.homeDir, env: deps.env ?? (deps.homeDir === os.homedir() ? process.env : {}), fetchImpl: deps.fetchImpl, sinceHandedOut });
    if (result.credits) credits.reports = [result.credits];
    deps.stderr?.(`${new Date().toISOString()} Reset credit request ${request.id.slice(0, 8)}: ${result.unknown ? 'no answer from Codex yet' : result.outcome}`);
    // Codex did not say whether it spent one: no answer goes up (the screen keeps waiting and takes no new
    // one for the account); the server hands this id back and it is asked again with the same key.
    if (result.unknown) continue;
    const sent = await fetchFn(`${deps.base}/v1/device/reset-requests/${encodeURIComponent(request.id)}`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ outcome: result.outcome, ...(result.credits ? { credits: result.credits } : {}) }),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null);
    // Not delivered: the server hands the same id back next time and the ledger answers without spending.
    if (sent?.ok) markResetReported(deps.homeDir, request.id);
  }
  credits.due = true;
  return true;
}
