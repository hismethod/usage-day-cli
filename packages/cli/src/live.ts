import fs from 'node:fs';
import path from 'node:path';
import { forgetLogsNotReadSince, readLogsIncrementally } from '@ai-usage-widget/collectors-local';

/**
 * `collect --push --live`, what the background job runs: one process that stays up, mostly asleep.
 * - Tokens: the AI tools' log folders are watched (FSEvents on macOS, inotify on Linux). The first
 *   change starts a LIVE_SETTLE_MS wait that gathers what follows, then one round reads only the
 *   bytes each log gained (fs-utils remembers how far it read) and sends the hours that changed.
 *   Where folders cannot be watched, the logs are read every LIVE_POLL_MS instead.
 * - Limits: asked again every LIVE_ACTIVE_LIMITS_MS while a log moved in the last LIVE_ACTIVE_MS,
 *   every LIVE_IDLE_LIMITS_MS otherwise. Rounds in between reuse the last answer. A failed
 *   request backs off on its own (native-limits), and Orca, when it answers, is still asked first.
 */
export const LIVE_SETTLE_MS = 30_000;
export const LIVE_POLL_MS = 30_000;
export const LIVE_ACTIVE_MS = 5 * 60_000;
export const LIVE_ACTIVE_LIMITS_MS = 90_000;
export const LIVE_IDLE_LIMITS_MS = 10 * 60_000;
/** Where folder events miss appends (Windows), how often the recent logs' sizes are looked at. */
export const LIVE_CHANGE_POLL_MS = 10_000;
/** `connect` sends the first sync itself; the job it starts waits this long before reading the same logs. */
export const LIVE_START_DELAY_MS = 30_000;

export interface LiveClock {
  /** Last time a log moved (a file event, or a round that found new tokens). */
  changedAt: number;
  /** First file event not yet read by a round, or 0. */
  dirtySince: number;
  limitsAt: number;
  roundAt: number;
  /** No file events here: read the logs on a timer instead. */
  polling: boolean;
}

/** Whether a round is due at `now` (and whether it asks for limits), or how long to sleep. */
export function liveNext(c: LiveClock, now: number): { refreshLimits: boolean } | { waitMs: number } {
  const limitsEvery = now - c.changedAt < LIVE_ACTIVE_MS ? LIVE_ACTIVE_LIMITS_MS : LIVE_IDLE_LIMITS_MS;
  const limitsDue = c.limitsAt + limitsEvery;
  const tokensDue = c.polling ? c.roundAt + LIVE_POLL_MS : c.dirtySince > 0 ? c.dirtySince + LIVE_SETTLE_MS : Infinity;
  if (now >= limitsDue) return { refreshLimits: true };
  if (now >= tokensDue) return { refreshLimits: false };
  return { waitMs: Math.min(limitsDue, tokensDue) - now };
}

/** 'restart': a new CLI was installed; the live sync ends and the background job starts it. */
export type LiveRoundResult = 'uninstalled' | 'restart' | { error: string } | { newTokens: boolean; again?: boolean };

export interface LiveDeps {
  homeDir: string;
  /** Log folders to watch, asked before each look (missing ones are watched once they appear, one no longer named is let go). */
  dirs: () => string[];
  round: (refreshLimits: boolean) => Promise<LiveRoundResult>;
  /** Whether a log grew without a folder event (Windows); asked every LIVE_CHANGE_POLL_MS. */
  changed?: () => Promise<boolean>;
  stderr: (line: string) => void;
  signal: AbortSignal;
  startDelayMs?: number;
  now?: () => number;
  /**
   * Work between rounds on its own clock, never at the same time as one (the reset requests a screen
   * sent, #246). `true`: the next round asks for limits at once.
   */
  side?: { everyMs: number; run: () => Promise<boolean> };
}

/** One live sync per home: a second start (cron every minute, a hand-run copy) leaves at once. */
function holdLock(homeDir: string): (() => void) | null {
  const file = path.join(homeDir, '.ai-usage-widget', 'live.pid');
  try {
    const pid = Number.parseInt(fs.readFileSync(file, 'utf8'), 10);
    if (pid > 0 && pid !== process.pid) {
      try {
        process.kill(pid, 0);
        return null; // that process is alive
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EPERM') return null; // alive, someone else's
      }
    }
  } catch {
    // No lock yet.
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, String(process.pid), { mode: 0o600 });
  return () => {
    try {
      if (fs.readFileSync(file, 'utf8') === String(process.pid)) fs.rmSync(file);
    } catch {
      // Already gone (disconnect removed it).
    }
  };
}

const isLog = (name: string | Buffer | null) => !name || /\.jsonl?$/.test(String(name));

export async function runLive(deps: LiveDeps): Promise<number> {
  const now = deps.now ?? Date.now;
  const release = holdLock(deps.homeDir);
  if (!release) {
    // Quiet for cron's start every minute; a person at a terminal is told.
    if (process.stderr.isTTY) deps.stderr('Live sync already running for this home folder.');
    return 0;
  }
  readLogsIncrementally();

  const clock: LiveClock = { changedAt: 0, dirtySince: 0, limitsAt: 0, roundAt: 0, polling: false };
  let wake: (() => void) | null = null;
  const watchers = new Map<string, fs.FSWatcher>();
  const onChange = (_event: string, name: string | Buffer | null) => {
    if (!isLog(name)) return;
    clock.changedAt = now();
    if (clock.dirtySince === 0) {
      clock.dirtySince = clock.changedAt;
      wake?.();
    }
  };
  const fallBackToPolling = () => {
    clock.polling = true;
    for (const w of watchers.values()) w.close();
    watchers.clear();
  };
  const watchNewFolders = () => {
    if (clock.polling) return;
    const dirs = deps.dirs();
    for (const [dir, watcher] of watchers) {
      if (dirs.includes(dir)) continue;
      watcher.close();
      watchers.delete(dir);
    }
    for (const dir of dirs) {
      if (watchers.has(dir) || !fs.existsSync(dir)) continue;
      try {
        const watcher = fs.watch(dir, { recursive: true }, onChange);
        watcher.on('error', fallBackToPolling);
        watchers.set(dir, watcher);
      } catch {
        return fallBackToPolling(); // recursive watch unsupported here (older Node on Linux)
      }
    }
  };

  let lastError = '';
  let busy = false;
  const poll =
    deps.changed &&
    setInterval(() => {
      if (busy || clock.polling || clock.dirtySince !== 0) return;
      void deps.changed!().then((grew) => grew && onChange('change', null), () => undefined);
    }, LIVE_CHANGE_POLL_MS);
  try {
    watchNewFolders();
    deps.stderr(
      `Live sync started: ${clock.polling ? `reading logs every ${LIVE_POLL_MS / 1000}s` : `watching ${watchers.size} log folder(s)`}.`,
    );
    const pause = (ms: number, wakeable: boolean) =>
      new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          deps.signal.removeEventListener('abort', done);
          wake = null;
          resolve();
        };
        const timer = setTimeout(done, ms);
        deps.signal.addEventListener('abort', done);
        if (wakeable) wake = done;
      });
    // Log events do not cut this short: connect's own first sync may be reading the same logs.
    // The first round after it asks for limits too (limitsAt 0).
    await pause(deps.startDelayMs ?? LIVE_START_DELAY_MS, false);
    let sideAt = 0;
    while (!deps.signal.aborted) {
      if (deps.side && now() >= sideAt) {
        sideAt = now() + deps.side.everyMs;
        if (await deps.side.run().catch(() => false)) clock.limitsAt = 0;
      }
      const next = liveNext(clock, now());
      if ('waitMs' in next) {
        await pause(deps.side ? Math.min(next.waitMs, Math.max(0, sideAt - now())) : next.waitMs, true);
        continue;
      }
      const startedAt = now();
      clock.dirtySince = 0;
      clock.roundAt = startedAt;
      if (next.refreshLimits) clock.limitsAt = startedAt;
      busy = true;
      const result = await deps.round(next.refreshLimits).catch((err: unknown) => ({ error: (err as Error).message }));
      busy = false;
      if (result === 'uninstalled' || result === 'restart') break;
      if ('error' in result) {
        // A server restart or a Wi-Fi drop is retried next round; the log gets it once, not every round.
        if (result.error !== lastError) deps.stderr(`${new Date(startedAt).toISOString()} Sync failed: ${result.error}`);
        lastError = result.error;
      } else {
        lastError = '';
        if (result.newTokens) clock.changedAt = Math.max(clock.changedAt, startedAt);
        if (result.again) clock.limitsAt = 0; // a removed service is back: read it now, not at the next limits round
        forgetLogsNotReadSince(startedAt); // every recent log was read this round; the rest fell out of the 30 days
      }
      watchNewFolders();
    }
  } finally {
    if (poll) clearInterval(poll);
    for (const w of watchers.values()) w.close();
    release();
  }
  return 0;
}
