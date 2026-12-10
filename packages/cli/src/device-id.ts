import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createAnonymousDeviceId } from '@ai-usage-widget/collectors-local';
import { readSyncState, syncStatePath } from './sync-state.js';

/**
 * This PC's device id, kept in `~/.ai-usage-widget/device.json` (0600) so it stays the same for good.
 * It used to be worked out each round from the host name, the OS and Node's CPU, so a Mac whose name
 * changed for a while (another "MacBook Air" on the network makes it "MacBook-Air-2.local") came back
 * as a second PC and its tokens were counted twice.
 *
 * Kept on disconnecting (connect.ts forgetThisComputer), so connecting this PC again is the same PC.
 */
export const deviceFilePath = (homeDir: string) => path.join(homeDir, '.ai-usage-widget', 'device.json');

const DEVICE_ID = /^dev-[0-9a-f]{12}$/;

interface DeviceFile {
  deviceId: string;
  /** A hash of the Mac's IOPlatformUUID: another one means the home moved (macOS only, see machineHash). */
  machine?: string;
}

export interface DeviceIdDeps {
  /** The machine's own id, hashed; undefined when it cannot be read (tests stand in for it). */
  machine?: () => string | undefined;
  /** The id worked out the old way (tests stand in for it). */
  derived?: () => string;
}

/**
 * Reads the kept id, or keeps one: on the first round the id this PC already sends under, so no key
 * changes (the one id in sync-state.json, else the old host-name hash). A home moved to another
 * Mac (the machine hash differs) gets a new id, so two machines never share one; it is worked out
 * from the kept id and the new machine, so two processes noticing the move at once agree. When the
 * file cannot be written, the id is still returned (the old behavior, worked out again next time).
 */
export function stableDeviceId(homeDir: string, deps: DeviceIdDeps = {}): string {
  const file = deviceFilePath(homeDir);
  const machine = (deps.machine ?? machineHash)();
  const kept = readDeviceFile(file);
  if (kept) {
    if (!kept.machine || !machine || kept.machine === machine) {
      if (!kept.machine && machine) writeDeviceFile(file, { deviceId: kept.deviceId, machine }, true);
      return kept.deviceId;
    }
    const moved = { deviceId: `dev-${crypto.createHash('sha256').update(`${kept.deviceId}:${machine}`).digest('hex').slice(0, 12)}`, machine };
    return writeDeviceFile(file, moved, true) ? moved.deviceId : kept.deviceId;
  }
  const first: DeviceFile = { deviceId: sentDeviceId(homeDir) ?? (deps.derived ?? createAnonymousDeviceId)(), ...(machine ? { machine } : {}) };
  // Created only if no other process made it first; theirs wins. One there but unreadable is replaced.
  if (writeDeviceFile(file, first, false)) return first.deviceId;
  const theirs = readDeviceFile(file);
  if (theirs) return theirs.deviceId;
  writeDeviceFile(file, first, true);
  return first.deviceId;
}

function readDeviceFile(file: string): DeviceFile | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    if (typeof raw.deviceId !== 'string' || !DEVICE_ID.test(raw.deviceId)) return undefined;
    return { deviceId: raw.deviceId, ...(typeof raw.machine === 'string' && raw.machine ? { machine: raw.machine } : {}) };
  } catch {
    return undefined;
  }
}

/**
 * Writes whole or not at all: a temp file, then a rename (`replace`) or a hard link that fails when
 * the file is already there (the first write, where two processes may race: the second reads the
 * first's). False when nothing was written.
 */
function writeDeviceFile(file: string, value: DeviceFile, replace: boolean): boolean {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    if (replace) fs.renameSync(tmp, file);
    else fs.linkSync(tmp, file);
    return true;
  } catch {
    return false;
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Its folder is not one (a file there): nothing was written.
    }
  }
}

/** The one device id this PC's sends were filed under (sync-state.json keys `<device>|<service>|…`), or none. */
function sentDeviceId(homeDir: string): string | undefined {
  const ids = new Set(Object.keys(readSyncState(syncStatePath(homeDir))?.sent ?? {}).map((k) => k.split('|')[0]));
  const [only] = ids;
  return ids.size === 1 && only && DEVICE_ID.test(only) ? only : undefined;
}

/**
 * The Mac's IOPlatformUUID, hashed (never kept or sent as is); undefined when it cannot be read and
 * on other systems. Only macOS is checked for a moved home (Migration Assistant copies it whole);
 * Linux machine-id can change on each boot (empty /etc on a read-only root), which would make a new
 * id every time, and on Windows it would mean running reg.exe each start.
 */
export function machineHash(platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== 'darwin') return undefined;
  try {
    const out = execFileSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8', timeout: 3_000, stdio: ['ignore', 'pipe', 'ignore'] });
    const id = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(out)?.[1];
    return id ? crypto.createHash('sha256').update(`usage-day-machine:${id}`).digest('hex').slice(0, 16) : undefined;
  } catch {
    return undefined;
  }
}
