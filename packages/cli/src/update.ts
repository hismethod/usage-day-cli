import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * A connected PC updates its own CLI (`~/.ai-usage-widget/bin/ai-usage.mjs`):
 * - The site serves `/connect/manifest.json` ({ version, sha256, size }) and `manifest.sig`, an
 *   Ed25519 signature made at deploy with a key kept offline (scripts/sign-cli-manifest.mjs). Only
 *   the public key is here: a site or CDN that is broken into cannot hand a PC other code.
 * - The live sync asks once a day, or at once when an ingest answer names a newer version.
 * - The file must match the signed size and sha256, and run `--version` on this Node saying the
 *   signed version, before it replaces the old one by rename (the old one stays as `ai-usage.prev.mjs`). The
 *   live sync then ends, and launchd, systemd, cron or Task Scheduler start the new one.
 * - A new version that starts MAX_UNCONFIRMED_STARTS times without one sync going through is put
 *   back to the previous one and never installed again.
 */

declare const __AI_USAGE_CLI_VERSION__: number | undefined;
/** When the CLI's code last changed (scripts/bundle.mjs). 0 in a development build, which never updates itself. */
export const CLI_VERSION = typeof __AI_USAGE_CLI_VERSION__ === 'number' ? __AI_USAGE_CLI_VERSION__ : 0;

export const UPDATE_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEASOxLcoRQ1XO9Qhh9ofQOiQelwW1f0ZMaJO5JHX4EgV8=
-----END PUBLIC KEY-----
`;
export const UPDATE_CHECK_MS = 24 * 3600_000;
export const MAX_UNCONFIRMED_STARTS = 3;
const MAX_CLI_BYTES = 10 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 30_000;

export interface UpdateState {
  checkedAt?: number;
  /** Installed by an update and not yet seen to sync: `previous` is in `ai-usage.prev.mjs`. */
  pending?: { version: number; previous: number; starts: number };
  /** Versions that were put back: never installed again. */
  skip?: number[];
}

const stateFile = (homeDir: string) => path.join(homeDir, '.ai-usage-widget', 'update.json');

export function readUpdateState(homeDir: string): UpdateState {
  try {
    return JSON.parse(fs.readFileSync(stateFile(homeDir), 'utf8')) as UpdateState;
  } catch {
    return {};
  }
}

function writeUpdateState(homeDir: string, state: UpdateState): void {
  fs.writeFileSync(stateFile(homeDir), JSON.stringify(state), { mode: 0o600 });
}

/** The CLI a connected PC runs, the only file that updates itself (not a checkout's dist/cli.js). */
export const installedCli = (homeDir: string) => path.join(homeDir, '.ai-usage-widget', 'bin', 'ai-usage.mjs');
/** Beside the CLI, ending in .mjs: Node reads a file as a module by its extension. */
const sibling = (cliPath: string, name: 'next' | 'prev') => cliPath.replace(/\.mjs$/, `.${name}.mjs`);

export interface UpdateOptions {
  homeDir: string;
  server: string;
  /** The running file (default: the installed CLI). */
  cliPath?: string;
  version?: number;
  fetchImpl?: typeof fetch;
  publicKey?: string;
  nowMs?: number;
}

/** Installs a newer CLI if the site offers one signed by the release key. Never throws. */
export async function updateCli(o: UpdateOptions): Promise<{ installed: number } | { skipped: string }> {
  const version = o.version ?? CLI_VERSION;
  const cliPath = o.cliPath ?? installedCli(o.homeDir);
  if (!version || !fs.existsSync(cliPath)) return { skipped: 'not_an_installed_cli' };
  const state = readUpdateState(o.homeDir);
  writeUpdateState(o.homeDir, { ...state, checkedAt: o.nowMs ?? Date.now() });
  const fetchFn = o.fetchImpl ?? fetch;
  const get = async (name: string) => {
    const res = await fetchFn(`${o.server.replace(/\/+$/, '')}/connect/${name}`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  };
  const next = sibling(cliPath, 'next');
  try {
    const [raw, sig] = await Promise.all([get('manifest.json'), get('manifest.sig')]);
    if (!crypto.verify(null, raw, o.publicKey ?? UPDATE_PUBLIC_KEY, Buffer.from(sig.toString('utf8').trim(), 'base64'))) {
      return { skipped: 'bad_signature' };
    }
    const m = JSON.parse(raw.toString('utf8')) as { version?: unknown; sha256?: unknown; size?: unknown };
    if (
      typeof m.version !== 'number' || !Number.isSafeInteger(m.version) ||
      typeof m.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(m.sha256) ||
      typeof m.size !== 'number' || !Number.isSafeInteger(m.size) || m.size <= 0 || m.size > MAX_CLI_BYTES
    ) {
      return { skipped: 'bad_manifest' };
    }
    if (m.version <= version) return { skipped: 'current' };
    if (state.skip?.includes(m.version)) return { skipped: 'put_back_before' };
    const body = await get('ai-usage.mjs');
    if (body.length !== m.size || crypto.createHash('sha256').update(body).digest('hex') !== m.sha256) {
      return { skipped: 'download_does_not_match' };
    }
    fs.writeFileSync(next, body, { mode: 0o600 });
    const said = await new Promise<string>((resolve) =>
      execFile(process.execPath, [next, '--version'], { timeout: 30_000, windowsHide: true }, (err, stdout) => resolve(err ? '' : String(stdout).trim())),
    );
    if (said !== String(m.version)) {
      fs.rmSync(next, { force: true });
      return { skipped: 'self_check_failed' };
    }
    fs.copyFileSync(cliPath, sibling(cliPath, 'prev'));
    fs.renameSync(next, cliPath);
    writeUpdateState(o.homeDir, { ...state, checkedAt: o.nowMs ?? Date.now(), pending: { version: m.version, previous: version, starts: 0 } });
    return { installed: m.version };
  } catch (err) {
    fs.rmSync(next, { force: true });
    return { skipped: (err as Error).message };
  }
}

/**
 * At each start of the live sync. A version an update just installed counts its starts; past
 * MAX_UNCONFIRMED_STARTS with no sync gone through, the previous file goes back in place and that version is
 * never installed again. Returns the version put back to, for the caller to end and be restarted.
 */
export function settleUpdateOnStart(homeDir: string, cliPath = installedCli(homeDir), version = CLI_VERSION): number | null {
  const state = readUpdateState(homeDir);
  const p = state.pending;
  if (!p || p.version !== version) return null;
  if (p.starts < MAX_UNCONFIRMED_STARTS) {
    writeUpdateState(homeDir, { ...state, pending: { ...p, starts: p.starts + 1 } });
    return null;
  }
  writeUpdateState(homeDir, { checkedAt: state.checkedAt, skip: [...(state.skip ?? []), p.version] });
  try {
    fs.renameSync(sibling(cliPath, 'prev'), cliPath);
  } catch {
    return null; // nothing to put back
  }
  return p.previous;
}

/** A sync went through on the version an update installed: it stays. */
export function confirmUpdate(homeDir: string, version = CLI_VERSION): void {
  const state = readUpdateState(homeDir);
  if (state.pending?.version === version) writeUpdateState(homeDir, { checkedAt: state.checkedAt, skip: state.skip });
}
