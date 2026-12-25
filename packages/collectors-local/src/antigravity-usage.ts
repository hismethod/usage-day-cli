import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { AgyStatus, UsageWindow } from '@ai-usage-widget/core';
import { unixToolDirs } from './fs-utils.js';
import { orcaWindows } from './orca-accounts.js';

/**
 * Antigravity's limits read from its own CLI (`agy -p /usage`), in a round Orca gave none (#257). On
 * by default (the admin, 2026-12-04): Google's Antigravity terms now allow running the unmodified CLI
 * headless and calling it from other tools (terms §6, FAQ), and Orca reads it again by default from
 * 1.4.288 (#54408). Its owner can turn it off on the web. The safeguards are Orca's, as of v1.4.288
 * (src/main/rate-limits/providers/antigravity): agy runs only where a saved sign-in is seen without
 * any prompt, never on a locked keychain, with the updater off, a deadline that ends its whole process
 * tree, at most every 15 minutes, and a stop after a sign-in page or a spent turn. No secret is read
 * and no Google API is called: agy does both.
 */

// Orca's antigravity-usage-command.ts. `--print-timeout` lets agy give up and say why before the process timeout.
export const AGY_USAGE_ARGS = ['-p', '/usage', '--output-format', 'json', '--print-timeout', '20s'] as const;
export const AGY_USAGE_TIMEOUT_MS = 30_000;
export const AGY_VERSION_TIMEOUT_MS = 5_000;
/** Before 1.1.11 `/usage` in print mode spends a model turn. */
export const AGY_MIN_VERSION = '1.1.11';
/** The first agy that reads the new sign-in slot, as Orca has it (agySignIn). */
const AGY_UNIFIED_VERSION = '1.5.30';
/** No background update (a Windows console stealing focus, Orca #27390) and none mid-read; agy wants `true`, not `1`. */
export const AGY_ENV = { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } as const;
/** At most this often, as Orca does. */
export const AGY_READ_EVERY_MS = 15 * 60_000;
/** agy runs only on a server "on" at most this old (review B1): turned off on the web, no run after. */
export const AGY_CONFIRMED_FOR_MS = 5 * 60_000;
/** The last reading is sent until this old (the screens' stale line), through a failed read or a restart (review S4). */
export const AGY_SEND_FOR_MS = 60 * 60_000;
const MAX_OUTPUT_BYTES = 512 * 1024;
const SESSION_MINUTES = 300;
const WEEKLY_MINUTES = 10_080;

interface AgyBucket {
  group: string;
  usedPercent: number;
  windowMinutes: number;
  resetsAt: number | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const text = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const resetTime = (v: unknown): number | null => {
  const at = text(v) ? new Date(v as string).getTime() : NaN;
  return Number.isFinite(at) ? at : null;
};
/** Orca's deriveMostConstrainedWindow: the bucket closest to its limit stands for the period. */
const worst = (buckets: AgyBucket[]): AgyBucket | null =>
  buckets.length === 0 ? null : buckets.reduce((a, b) => (b.usedPercent > a.usedPercent ? b : a));

/**
 * One `{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[…]}}}` line from agy's output
 * (log noise around it allowed), in the shape `orca account list --json` gives Antigravity, so the
 * windows come out with the same keys and names as through Orca. Null when there is no such reply.
 */
export function parseAgyUsage(stdout: string): { status: 'ok'; session: AgyBucket | null; weekly: AgyBucket | null; buckets: AgyBucket[] } | null {
  for (const line of stdout.split('\n')) {
    let value: unknown;
    try {
      value = line.trim().startsWith('{') ? JSON.parse(line.trim()) : null;
    } catch {
      continue;
    }
    if (!isRecord(value) || value.status !== 'SUCCESS' || !isRecord(value.command) || value.command.name !== 'usage') continue;
    const data = value.command.data;
    if (!isRecord(data) || !Array.isArray(data.groups)) continue;
    const buckets: AgyBucket[] = [];
    for (const group of data.groups) {
      const name = isRecord(group) ? text(group.name) : null;
      if (!name || !Array.isArray(group.buckets)) continue;
      for (const raw of group.buckets) {
        // Disabled means unmetered: drawn as unused it would invent room beside a pool that is out (Orca #22511).
        if (!isRecord(raw) || raw.disabled === true || typeof raw.remaining_fraction !== 'number' || !Number.isFinite(raw.remaining_fraction)) continue;
        const minutes = raw.window === 'weekly' ? WEEKLY_MINUTES : raw.window === '5h' ? SESSION_MINUTES : 0;
        buckets.push({ group: name, usedPercent: Math.min(100, Math.max(0, Math.round((1 - raw.remaining_fraction) * 100))), windowMinutes: minutes, resetsAt: resetTime(raw.reset_time) });
      }
    }
    if (data.groups.length > 0 && buckets.length === 0) continue;
    return {
      status: 'ok',
      session: worst(buckets.filter((b) => b.windowMinutes === SESSION_MINUTES)),
      weekly: worst(buckets.filter((b) => b.windowMinutes === WEEKLY_MINUTES)),
      buckets,
    };
  }
  return null;
}

/** A turn or a conversation in the output: agy took `/usage` as a prompt and spent quota on it. */
export function agyRanModelTurn(stdout: string): boolean {
  return stdout.split('\n').some((line) => {
    try {
      const v = JSON.parse(line.trim()) as Record<string, unknown>;
      return (typeof v.num_turns === 'number' && v.num_turns > 0) || text(v.conversation_id) !== null;
    } catch {
      return false;
    }
  });
}

/** agy 1.4.2 prints this after opening a browser sign-in page, then waits for it. */
export const agyAskedSignIn = (stderr: string): boolean => stderr.includes('Authentication required. Please visit the URL');

/** `1.5.23` (or `agy 1.5.23`) at least `min`. */
export function agyVersionOk(output: string, min = AGY_MIN_VERSION): boolean {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(output);
  if (!m) return false;
  const [a, b, c] = min.split('.').map(Number);
  const v = [Number(m[1]), Number(m[2]), Number(m[3])];
  return v[0]! !== a ? v[0]! > a! : v[1]! !== b ? v[1]! > b! : v[2]! >= c!;
}

export interface AgyRun {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** One command's answer: `security` and `osascript` on macOS, `cmdkey` on Windows (tests stand in for them). */
export type Probe = (program: string, args: readonly string[], timeoutMs: number) => Promise<{ code: number | null; stdout: string }>;

export interface AgyUsageDeps {
  homeDir: string;
  nowMs: number;
  /** When the switch was turned on (or the default's date): a new one lifts a stop held for the last. */
  since: number;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  /** Stands in for running agy (tests): this module's tests never start it. */
  run?: (program: string, args: readonly string[], timeoutMs: number) => Promise<AgyRun>;
  /** Stands in for `security` / `osascript` / `cmdkey` (tests). */
  probe?: Probe;
}

export { AGY_STATUSES, type AgyStatus } from '@ai-usage-widget/core';

export type AgyUsageResult = { windows: UsageWindow[]; readAt: number } | { status: Exclude<AgyStatus, 'ok'>; evidence?: string };

/**
 * Where agy lives: PATH (a LaunchAgent's is short, and a sync started before agy was installed has
 * the old one), then its installer's folder: `%LOCALAPPDATA%\agy\bin` on Windows (install.ps1, as
 * Orca's windowsLocalAppDataBinDirectories), `~/.local/bin` elsewhere. On macOS also where `codex` is
 * looked for (Homebrew, npm's global prefix), as a LaunchAgent's PATH has none of them.
 */
export function agyCandidates(homeDir: string, env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): string[] {
  const win = platform === 'win32';
  const installed = win ? [env.LOCALAPPDATA, path.join(homeDir, 'AppData', 'Local')].filter(Boolean).map((dir) => path.join(dir!, 'agy', 'bin')) : [];
  const local = platform === 'darwin' ? unixToolDirs(homeDir) : [path.join(homeDir, '.local', 'bin')];
  const dirs = [...(env.PATH ?? env.Path ?? '').split(win ? ';' : ':').filter(Boolean), ...installed, ...local];
  return [...new Set(dirs.map((dir) => path.join(dir, win ? 'agy.exe' : 'agy')))].filter((file) => fs.existsSync(file));
}

/** A Windows program by absolute path, so nothing of that name earlier on PATH answers (Orca's windowsSystem32Binary). */
const system32 = (name: string) => path.win32.join(process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows', 'System32', name);

/** Our own settings stay ours: agy gets the environment without this program's variables (review S10). */
const agyEnv = (env: Record<string, string | undefined>) => ({
  ...Object.fromEntries(Object.entries(env).filter(([k]) => !/^AI_USAGE_/i.test(k))),
  ...AGY_ENV,
});

/**
 * Runs agy and, past the deadline, ends its whole process tree (review S5): the group on macOS and
 * Linux (TERM, then KILL two seconds later), `taskkill /T` on Windows. It answers within the deadline
 * plus three seconds whatever agy does. On Windows it starts as Orca's resolveSpawn starts it: hidden,
 * no shell, not detached, no standard handle inherited, so Node adds CREATE_NO_WINDOW and no console
 * flashes up even from a windowless parent; agy's own updater, which opened one (Orca #27390), is off.
 */
export function runAgy(program: string, args: readonly string[], timeoutMs: number, env: Record<string, string | undefined>): Promise<AgyRun> {
  return new Promise((resolve) => {
    const win = process.platform === 'win32';
    const child = spawn(program, [...args], { env: agyEnv(env), windowsHide: true, detached: !win, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let done = false;
    const take = (buf: string, chunk: Buffer) => (buf.length < MAX_OUTPUT_BYTES ? buf + chunk.toString('utf8') : buf);
    child.stdout?.on('data', (c: Buffer) => (stdout = take(stdout, c)));
    child.stderr?.on('data', (c: Buffer) => (stderr = take(stderr, c)));
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (win) execFile(system32('taskkill.exe'), ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => undefined);
        else if (child.pid) process.kill(-child.pid, signal);
      } catch {
        // Already gone.
      }
    };
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      clearTimeout(hard);
      resolve({ code, stdout: stdout.slice(0, MAX_OUTPUT_BYTES), stderr: stderr.slice(0, MAX_OUTPUT_BYTES), timedOut });
    };
    const deadline = setTimeout(() => {
      timedOut = true;
      kill('SIGTERM');
      setTimeout(() => kill('SIGKILL'), 2_000).unref();
    }, timeoutMs);
    const hard = setTimeout(() => finish(null), timeoutMs + 3_000);
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code));
  });
}

const runQuiet: Probe = (program, args, timeoutMs) =>
  new Promise((resolve) => {
    execFile(program, [...args], { timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 }, (err, stdout) =>
      resolve({ code: err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : null) : 0, stdout: String(stdout ?? '') }),
    );
  });

// Orca's native-macos-credentials.ts: SecKeychainGetStatus reads the lock state without ever showing an unlock dialog.
const KEYCHAIN_LOCK_CHECK_JXA = [
  'ObjC.import("Security");',
  'function run(argv) {',
  '  var status = Ref();',
  '  var err;',
  '  if (argv.length > 0 && argv[0]) {',
  '    var ref = Ref();',
  '    err = $.SecKeychainOpen(argv[0], ref);',
  '    if (err !== 0) return "error";',
  '    err = $.SecKeychainGetStatus(ref[0], status);',
  '  } else {',
  '    err = $.SecKeychainGetStatus(null, status);',
  '  }',
  '  if (err !== 0) return "error";',
  '  return (status[0] & 1) ? "unlocked" : "locked";',
  '}',
].join('\n');
const ITEM_NOT_FOUND = 44; // errSecItemNotFound

/** agy's sign-in in Windows Credential Manager: go-keyring's generic credential `service:user` (Orca's native-windows-credentials.ts). */
const AGY_WINDOWS_CREDENTIAL = 'gemini:antigravity';
// A listed credential is an indented `<label>: <target>` line (`대상: gemini:antigravity` on Korean Windows 11,
// seen in the VM for a CredWriteW generic credential, #285); some show `LegacyGeneric:target=<target>`. The
// header names the target too, but never right after `:` or `=` at a line's end.
const windowsEntry = (target: string) => new RegExp(`[:=][ \\t]*${target}[ \\t]*$`, 'im');

/**
 * What `cmdkey /list:gemini:antigravity` says: the credential is there, it is not (the listing came
 * and has no indented entry at all, only its header and `* NONE *`), or no telling (failed, timed
 * out, empty, or another credential only). Read by the target name and the layout alone, which no
 * language changes; a listing piped as UTF-16 reads the same once its NULs go.
 */
export function windowsCredentialListed(listing: { code: number | null; stdout: string }, target = AGY_WINDOWS_CREDENTIAL): 'present' | 'absent' | 'unknown' {
  const out = listing.stdout.replace(/\0/g, '');
  if (listing.code !== 0 || !out.trim()) return 'unknown';
  if (windowsEntry(target).test(out)) return 'present';
  return /^[ \t]+\S/m.test(out) ? 'unknown' : 'absent';
}

/**
 * Whether agy holds a saved sign-in here, told without any prompt (review B2, Orca #54524), and what
 * marks it (its time), so a stop held for a sign-in lifts once that changes. In agy's own order, as
 * Orca's agy-credential-presence.ts (review N3): on macOS the keychain first, its item's attributes
 * (never its secret: no `-w`) and its lock state, so a locked keychain stops it even beside a token
 * file; on Windows Credential Manager (#285), which has no lock and no dialog, through cmdkey, which
 * lists targets and never secrets; then agy's file store. Credential Manager gives no time, so there a
 * stop lifts when the switch is turned on again, not on a new sign-in. On Linux only the file store
 * can be seen without a prompt (agy may keep the sign-in in the Secret Service): without it, or when
 * cmdkey cannot tell, agy is not asked.
 *
 * agy 1.5.30's new Google sign-in goes to a slot of its own in the same stores (`antigravity-unified`), and a mark in
 * `~/.gemini` says agy now reads that one alone (seen with agy 1.6.4; Orca 1.4.319 follows it the same way, with this
 * Windows name). So with the mark the new slot comes first, then the old one as before. Linux keeps the old slot only:
 * there agy puts the mark elsewhere when it uses the file store, the only one seen here.
 */
export async function agySignIn(
  homeDir: string,
  platform: NodeJS.Platform = process.platform,
  probe: Probe = runQuiet,
  unified = (platform === 'darwin' || platform === 'win32') && fs.existsSync(path.join(homeDir, '.gemini', 'antigravity-unified-session')),
): Promise<{ evidence: string; unified: boolean } | { status: 'signed_out' | 'keychain_locked' | 'cannot_check' }> {
  let told = platform === 'darwin' || platform === 'win32';
  for (const slot of unified ? ['-unified', ''] : ['']) {
    const found = (evidence: string) => ({ evidence, unified: slot !== '' });
    if (platform === 'win32') {
      const target = AGY_WINDOWS_CREDENTIAL + slot;
      const listed = windowsCredentialListed(await probe(system32('cmdkey.exe'), [`/list:${target}`], 5_000), target);
      if (listed === 'present') return found(`wincred${slot}`);
      if (listed === 'unknown') told = false;
    }
    if (platform === 'darwin') {
      const item = await probe('/usr/bin/security', ['find-generic-password', '-s', 'gemini', '-a', `antigravity${slot}`], 3_000);
      if (item.code === 0 && item.stdout) {
        // Attributes read even from a locked keychain: its lock state decides, as agy would prompt to unlock it.
        const keychain = /^keychain:\s+"(.+)"$/m.exec(item.stdout)?.[1];
        const lock = await probe('/usr/bin/osascript', ['-l', 'JavaScript', '-e', KEYCHAIN_LOCK_CHECK_JXA, ...(keychain ? [keychain] : [])], 5_000);
        if (lock.stdout.trim() !== 'unlocked') return { status: 'keychain_locked' };
        const changed = /"mdat"<timedate>=(?:0x[0-9A-F]+\s+)?"([^"]+)"/.exec(item.stdout)?.[1] ?? 'present';
        return found(`keychain:${changed}`);
      }
      if (item.code !== ITEM_NOT_FOUND) return { status: 'keychain_locked' };
    }
    try {
      const file = fs.statSync(path.join(homeDir, '.gemini', 'antigravity-cli', `antigravity-oauth-token${slot}`));
      if (file.isFile()) return found(`file:${Math.round(file.mtimeMs)}`);
    } catch {
      // No file store.
    }
  }
  return { status: told ? 'signed_out' : 'cannot_check' };
}

/**
 * What this PC keeps about reading agy (`~/.ai-usage-widget/agy-usage.json`, 0600), so a restart, the
 * one-off `collect` and a second process all keep to it (review S2): the server's last answer about
 * the switch, when agy was last run, the last reading (sent until it is an hour old, review S4), a
 * stop, and the last outcome for the web.
 */
export interface AgyState {
  /** The switch as the server last said (`since`: on from then; 0: off), and when it said so. */
  switch?: { since: number; at: number };
  askedAt?: number;
  lastRunAt?: number;
  /** Whose it is, as named when it was read (none: the server's card for this PC, index.ts agyLimits). */
  reading?: { windows: UsageWindow[]; readAt: number; accountKey?: string };
  /** A sign-in page or a spent turn: no run while the switch's `since` and the sign-in's `evidence` are the same. */
  hold?: { since: number; evidence: string; status: 'held' | 'signed_out' };
  status?: { status: AgyStatus; at: number };
  /** The `status` the server last heard (cli agy-switch.ts), and through which link (its hash): the same one is not said again (review N6). */
  reported?: { status: AgyStatus; at: number; to?: string };
}

const stateFile = (homeDir: string) => path.join(homeDir, '.ai-usage-widget', 'agy-usage.json');

export function readAgyState(homeDir: string): AgyState {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile(homeDir), 'utf8')) as unknown;
    return raw && typeof raw === 'object' ? (raw as AgyState) : {};
  } catch {
    return {};
  }
}

/** False when it could not be kept (a read-only home, a full disk): agy is then not run (review N2). */
export function writeAgyState(homeDir: string, state: AgyState): boolean {
  try {
    const file = stateFile(homeDir);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
    return true;
  } catch {
    return false;
  }
}

/**
 * One read, Orca's way: agy found, a saved sign-in seen (else agy is not started, so no browser sign-in
 * page and no keychain dialog), a version that answers `/usage` without a model turn, then the read. A
 * sign-in page it opened anyway, or a turn it spent, holds every later read until the switch is turned
 * on again or the sign-in changes (review S8). Too old stays quiet.
 */
export async function readAgyUsage(deps: AgyUsageDeps, hold?: AgyState['hold']): Promise<AgyUsageResult> {
  const env = deps.env ?? process.env;
  const program = agyCandidates(deps.homeDir, env, deps.platform)[0];
  if (!program) return { status: 'not_found' };
  const isHeld = (evidence: string) => hold?.since === deps.since && hold.evidence === evidence;
  let signIn = await agySignIn(deps.homeDir, deps.platform, deps.probe);
  if ('status' in signIn) return signIn;
  if (isHeld(signIn.evidence)) return { status: 'held', evidence: signIn.evidence };
  const run = deps.run ?? ((p, args, ms) => runAgy(p, args, ms, env));
  const version = await run(program, ['--version'], AGY_VERSION_TIMEOUT_MS);
  const said = version.stdout.trim() ? version.stdout : version.stderr;
  if (version.code !== 0 || version.timedOut || !agyVersionOk(said)) return { status: 'too_old' };
  if (signIn.unified && !agyVersionOk(said, AGY_UNIFIED_VERSION)) {
    // An older agy beside a newer one reads the old slot alone: without a sign-in there it would open a sign-in page.
    signIn = await agySignIn(deps.homeDir, deps.platform, deps.probe, false);
    if ('status' in signIn) return { status: 'too_old' };
    if (isHeld(signIn.evidence)) return { status: 'held', evidence: signIn.evidence };
  }
  const result = await run(program, AGY_USAGE_ARGS, AGY_USAGE_TIMEOUT_MS);
  const reading = parseAgyUsage(result.stdout);
  if (!reading && agyAskedSignIn(result.stderr)) return { status: 'signed_out', evidence: signIn.evidence };
  if (!reading && agyRanModelTurn(result.stdout)) return { status: 'held', evidence: signIn.evidence };
  if (!reading) return { status: 'failed' };
  const windows = orcaWindows(reading);
  return windows.length > 0 ? { windows, readAt: deps.nowMs } : { status: 'failed' };
}
