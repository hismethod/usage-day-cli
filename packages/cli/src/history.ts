import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { HISTORY_PROVIDERS, HistoryPayloadSchema, type HistoryPayload } from '@ai-usage-widget/core';
import { isOff, readHistory, type OffList } from '@ai-usage-widget/collectors-local';
import { networkReason } from './network.js';

/**
 * The history backfill's own record (`~/.ai-usage-widget/history.json`): for which server, token and
 * device id (`key`) it last started, how many starts in a row did not finish (`runs`), and when one did.
 * Only the live sync starts one.
 */
export const historyStatePath = (homeDir: string) => path.join(homeDir, '.ai-usage-widget', 'history.json');

/** A start that never reported done (a crash, no network, a log it could not read) is tried again this long after, while the server still asks. */
export const HISTORY_RETRY_MS = 6 * 3600_000;
/** After this many starts in a row without a done (a day), it tries once a week instead: never for good. */
export const HISTORY_MAX_RUNS = 4;
export const HISTORY_SLOW_RETRY_MS = 7 * 86_400_000;

/** What the history record is kept for: the server and token (sync-state syncTarget) and this PC's device id. */
export const historyKey = (target: string, deviceId: string) => `${target}\n${deviceId}`;

interface HistoryState {
  key?: string;
  startedAt?: number;
  runs?: number;
  doneAt?: number;
}

function readState(homeDir: string): HistoryState {
  try {
    return JSON.parse(fs.readFileSync(historyStatePath(homeDir), 'utf8')) as HistoryState;
  } catch {
    return {};
  }
}

function writeState(homeDir: string, state: HistoryState): void {
  fs.mkdirSync(path.dirname(historyStatePath(homeDir)), { recursive: true, mode: 0o700 });
  fs.writeFileSync(historyStatePath(homeDir), `${JSON.stringify(state)}\n`, { mode: 0o600 });
}

type Spawn = (cmd: string, args: string[], env: Record<string, string>) => void;

const spawnApart: Spawn = (cmd, args, env) =>
  spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, ...env } })
    .on('error', () => undefined)
    .unref();

/**
 * The server asked this PC for its older days (`history: true` on an ingest answer, which it says only
 * while it still wants some): starts `collect --history` as a process of its own, so a long first read
 * never holds the live sync. Not again within HISTORY_RETRY_MS of the last start for the same key, nor
 * within HISTORY_SLOW_RETRY_MS once HISTORY_MAX_RUNS starts in a row did not finish; a record that cannot
 * be written starts nothing. `true` when it started one.
 */
export function startHistory(o: { homeDir: string; key: string; nowMs: number; command: string[]; env: Record<string, string>; spawn?: Spawn }): boolean {
  const state = readState(o.homeDir);
  const same = state.key === o.key;
  const wait = (state.runs ?? 0) >= HISTORY_MAX_RUNS ? HISTORY_SLOW_RETRY_MS : HISTORY_RETRY_MS;
  if (same && o.nowMs - (state.startedAt ?? 0) < wait) return false;
  try {
    writeState(o.homeDir, { key: o.key, startedAt: o.nowMs, runs: (same ? (state.runs ?? 0) : 0) + 1, ...(same && state.doneAt ? { doneAt: state.doneAt } : {}) });
  } catch {
    return false;
  }
  (o.spawn ?? spawnApart)(o.command[0]!, o.command.slice(1), o.env);
  return true;
}

class Refused extends Error {}

/**
 * `collect --history`: this PC's days before its sync window, up to 13 months (collectors-local
 * readHistory), a month a request to POST /v1/ingest/history as each is read, then one that says `done`
 * with the tools that found no card (each answer's `waiting`), which counts only when the server answers
 * it was recorded. While a tool's logs could not all be read it stops short of done, so the server asks
 * again and a later start sends what it could not (startHistory). At the lowest priority the system
 * gives (cli.ts). Prints one line of numbers.
 */
export async function runHistory(o: {
  homeDir: string;
  /** The ingest address (`…/v1/ingest`). */
  ingestUrl: string;
  token: string | undefined;
  deviceId: string;
  key: string;
  /** Removed services (off.ts): not read, and said to be waiting, so the server asks again once one has a card. */
  off?: OffList;
  stderr: (line: string) => void;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}): Promise<number> {
  const stamp = () => new Date().toISOString();
  if (!o.token) {
    o.stderr(`${stamp()} History not sent: no ingest token`);
    return 2;
  }
  const startedAt = Date.now();
  const post = async (body: HistoryPayload): Promise<{ kept?: unknown; dropped?: unknown; waiting?: unknown; done?: unknown }> => {
    const response = await (o.fetchImpl ?? fetch)(`${o.ingestUrl}/history`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${o.token}` },
      body: JSON.stringify(HistoryPayloadSchema.parse(body)),
      signal: AbortSignal.timeout(60_000),
    });
    const answer = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!response.ok || !answer || typeof answer !== 'object') {
      throw new Refused(`HTTP ${response.status}${typeof answer?.error === 'string' ? ` (${answer.error})` : ''}`);
    }
    return answer;
  };
  const count = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) ? n : 0);
  let kept = 0;
  let dropped = 0;
  const waiting = new Set<(typeof HISTORY_PROVIDERS)[number]>(HISTORY_PROVIDERS.filter((tool) => isOff(o.off, tool)));
  let read: Awaited<ReturnType<typeof readHistory>>;
  let last: Awaited<ReturnType<typeof post>>;
  try {
    read = await readHistory({ homeDir: o.homeDir, nowMs: o.nowMs, off: o.off }, async (month) => {
      const answer = await post({ deviceId: o.deviceId, ...month });
      kept += count(answer.kept);
      dropped += count(answer.dropped);
      for (const tool of HISTORY_PROVIDERS) if (Array.isArray(answer.waiting) && answer.waiting.includes(tool)) waiting.add(tool);
    });
    if (read.incomplete.length > 0) {
      o.stderr(`${stamp()} History sent without done: logs of ${read.incomplete.join(', ')} could not all be read, tried again later`);
      return 1;
    }
    last = await post({ deviceId: o.deviceId, month: read.before.slice(0, 7), providers: [], done: true, waiting: [...waiting] });
  } catch (err) {
    const offline = err instanceof TypeError || (err as Error | undefined)?.name === 'TimeoutError';
    o.stderr(`${stamp()} History not sent: ${err instanceof Refused ? err.message : offline ? networkReason(err) : ((err as Error | undefined)?.name ?? 'error')}`);
    return 1;
  }
  if (last.done !== true) {
    o.stderr(`${stamp()} History not done: the server did not record it`);
    return 1;
  }
  writeState(o.homeDir, { key: o.key, startedAt, runs: 0, doneAt: Date.now() });
  const held = Array.isArray(last.waiting) && last.waiting.length > 0 ? `, waiting for a card: ${last.waiting.join(', ')}` : '';
  o.stderr(
    `${stamp()} History sent: ${read.months} month(s), ${kept} day(s) kept, ${dropped} already there${held} ` +
      `(${read.filesScanned} files, ${((Date.now() - startedAt) / 1000).toFixed(1)}s)`,
  );
  return 0;
}
