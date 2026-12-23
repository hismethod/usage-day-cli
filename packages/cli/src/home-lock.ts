import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/** A process can die while holding the lock (including during its own launchd removal).
 * Unlink only the unique marker we observed. A replacement lock is never empty, so rmdir
 * cannot remove a new owner's directory even when several processes recover the same lock. */
function release(dir: string, marker: string): void {
  try {
    fs.unlinkSync(path.join(dir, marker));
    fs.rmdirSync(dir);
  } catch {
    // Another contender already removed the marker or replaced the empty directory.
  }
}

function recover(dir: string): void {
  let markers: string[];
  try {
    markers = fs.readdirSync(dir);
    if (!markers.length) fs.rmdirSync(dir);
  } catch {
    return;
  }
  const marker = markers[0];
  if (markers.length !== 1 || !marker || !/^\d+-[a-zA-Z0-9]+$/.test(marker)) return;
  try {
    process.kill(Number.parseInt(marker, 10), 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') release(dir, marker);
  }
}

/** Only mutations take this lock. Never wait for collection or network traffic inside it. */
export async function withHomeLock<T>(home: string, work: () => T | Promise<T>): Promise<T> {
  const dir = path.join(home, '.ai-usage-widget', 'cli.lock');
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  const pending = fs.mkdtempSync(dir + '-');
  const marker = process.pid + '-' + pending.slice(-6);
  let acquired = false;
  try {
    // Publish an already nonempty directory atomically. rename cannot replace a nonempty directory.
    fs.writeFileSync(path.join(pending, marker), '', { mode: 0o600 });
    const until = Date.now() + 15_000;
    for (;;) {
      try {
        fs.renameSync(pending, dir);
        acquired = true;
        break;
      } catch (error) {
        if (!['ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        if (Date.now() >= until) throw new Error('Another Usage.day command is still updating this PC. Try again.');
        recover(dir);
        await delay(25);
      }
    }
    return await work();
  } finally {
    release(acquired ? dir : pending, marker);
  }
}
