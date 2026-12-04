import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { accountKeyFor, deriveAccountKey, isSensitiveDataFree, RESET_CREDIT_GROUP, RESET_FRESH_MS, RESET_REDELIVER_MS, type ResetCreditItem, type ResetCreditReport, type ResetOutcome } from '@ai-usage-widget/core';
import { codexHome } from './native-limits.js';

/**
 * Codex reset credits on this PC (#246), read and used with the PC's own Codex login.
 *
 * Codex's own app server first (`codex app-server`, JSON-RPC over stdio): `account/rateLimits/read`
 * gives the count, each credit's expiry and the account it is for; `account/rateLimitResetCredit/consume`
 * spends one. Where that cannot be asked (no Codex CLI on PATH, a version without the methods), the same
 * chatgpt.com endpoints Codex and Orca use, with the login in `auth.json`. A use never switches road once
 * it was sent: a lost answer is asked again on the same road with the same key.
 *
 * Only the count, expiries and a hash of the account id ever leave this module. The token stays in memory.
 */

const RPC_TIMEOUT_MS = 20_000;
const HTTP_TIMEOUT_MS = 8_000;
const CONSUME_TIMEOUT_MS = 30_000;
const WHAM = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits';
/** After a reset, the count is read again this many times, this far apart, until it moves (Codex can lag). */
export const REREAD_DELAYS_MS = [0, 2_000, 4_000];

export type ResetRoad = 'app_server' | 'wham';

/** Who is signed in: the account (a Team workspace is one for everyone in it) and the person, as card keys. */
export interface CodexWho {
  accountKey: string;
  userKey?: string;
}

export interface CodexCredits extends CodexWho {
  available: number;
  expiresAt: number | null;
  /** Each available one, when Codex lists them (it may list fewer than `available`). */
  list?: ResetCreditItem[];
}

/** The ChatGPT user id as a key: never the id itself. */
const userKeyOf = (id: unknown) => (typeof id === 'string' && id ? deriveAccountKey(`chatgpt-user:${id}`) : undefined);

/** The same account, and the same person when the request says which (a person it cannot tell is not the same). */
export function sameWho(now: CodexWho | null, want: { accountKey: string; userKey?: string | null }): boolean {
  return Boolean(now && now.accountKey === want.accountKey && (!want.userKey || now.userKey === want.userKey));
}

/** One JSON-RPC exchange with a fresh `codex app-server`: initialize, then the calls, then it is stopped. */
export type AppServerCall = (method: string, params: unknown) => Promise<unknown>;
export type RunAppServer = <T>(session: (call: AppServerCall) => Promise<T>) => Promise<T>;

export interface ResetCreditDeps {
  homeDir: string;
  env: Record<string, string | undefined>;
  nowMs?: () => number;
  fetchImpl?: typeof fetch;
  /** Stands in for spawning `codex app-server` (tests). */
  runAppServer?: RunAppServer;
  sleep?: (ms: number) => Promise<void>;
  /** Time since the PC asked the server for this request (a `sleepStopwatch` started then); default: since the use began. */
  sinceHandedOut?: () => number;
}

/**
 * Time since it was started on the clocks that keep running while the PC sleeps, whichever has run
 * longer: uptime (setting the PC's clock does not move it) and the wall clock. Never Node's monotonic
 * clock, which stops with the lid shut. Each is read only against itself, so a PC clock that is off does not matter.
 */
export function sleepStopwatch(uptime: () => number = os.uptime, wall: () => number = Date.now): () => number {
  const [up, at] = [uptime(), wall()];
  return () => Math.max((uptime() - up) * 1000, wall() - at);
}

/** The app server could not be asked at all (not there, too old, would not start): the other road may be taken. */
class NoAppServer extends Error {}

// ---------------------------------------------------------------- app server

/** Where `codex` may be: PATH lacks it under launchd and Task Scheduler. */
export function codexCliCandidates(platform: NodeJS.Platform = process.platform, env: Record<string, string | undefined> = process.env, homeDir = os.homedir()): string[] {
  if (platform === 'win32') {
    const dirs = [...(env.PATH ?? env.Path ?? '').split(';'), env.APPDATA && path.win32.join(env.APPDATA, 'npm')].filter((d): d is string => Boolean(d));
    return dirs.flatMap((dir) => ['codex.exe', 'codex.cmd'].map((name) => path.win32.join(dir, name))).filter((file) => fs.existsSync(file));
  }
  const dirs = [...(env.PATH ?? '').split(':'), path.join(homeDir, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', path.join(homeDir, '.npm-global', 'bin')];
  return [...new Set(dirs.filter(Boolean).map((dir) => path.join(dir, 'codex')))].filter((file) => fs.existsSync(file));
}

function spawnAppServer(binary: string, codexHomeDir: string | undefined) {
  // A .cmd only runs through cmd.exe; the arguments are fixed words.
  const [file, args] = /\.cmd$/i.test(binary) ? ['cmd.exe', ['/d', '/s', '/c', `""${binary}" -c approval_policy=never app-server"`]] : [binary, ['-c', 'approval_policy=never', 'app-server']];
  return spawn(file, args, {
    cwd: os.tmpdir(),
    env: { ...process.env, ...(codexHomeDir ? { CODEX_HOME: codexHomeDir } : {}) },
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
    windowsVerbatimArguments: /\.cmd$/i.test(binary),
  });
}

export function defaultRunAppServer(deps: { homeDir: string; env: Record<string, string | undefined> }): RunAppServer {
  return async (session) => {
    const binary = codexCliCandidates(process.platform, { ...process.env, ...deps.env }, deps.homeDir)[0];
    if (!binary) throw new NoAppServer('codex_cli_not_found');
    const child = spawnAppServer(binary, deps.env.CODEX_HOME?.trim() || undefined);
    const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    let nextId = 0;
    let buffer = '';
    const failAll = (err: Error) => {
      for (const w of waiting.values()) w.reject(err);
      waiting.clear();
    };
    child.on('error', () => failAll(new NoAppServer('codex_cli_failed_to_start')));
    child.on('close', () => failAll(new Error('app_server_closed')));
    child.stdin.on('error', () => undefined);
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      let nl: number;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let msg: { id?: unknown; result?: unknown; error?: { code?: number; message?: string } };
        try {
          msg = JSON.parse(line) as typeof msg;
        } catch {
          continue;
        }
        const w = typeof msg.id === 'number' ? waiting.get(msg.id) : undefined;
        if (!w) continue;
        waiting.delete(msg.id as number);
        if (msg.error) w.reject(Object.assign(new Error(`rpc_error_${msg.error.code ?? ''}`), { rpcCode: msg.error.code }));
        else w.resolve(msg.result);
      }
    });
    const call: AppServerCall = (method, params) =>
      new Promise((resolve, reject) => {
        const id = ++nextId;
        const timer = setTimeout(() => {
          waiting.delete(id);
          reject(new Error('app_server_timeout'));
        }, method.endsWith('/consume') ? CONSUME_TIMEOUT_MS : RPC_TIMEOUT_MS);
        waiting.set(id, {
          resolve: (v) => (clearTimeout(timer), resolve(v)),
          reject: (e) => (clearTimeout(timer), reject(e)),
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })}\n`);
      });
    try {
      try {
        await call('initialize', { clientInfo: { name: 'usage-day', title: null, version: '1' }, capabilities: null });
      } catch {
        throw new NoAppServer('app_server_did_not_start');
      }
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized' })}\n`);
      return await session(call);
    } finally {
      child.kill();
    }
  };
}

const isMissingMethod = (err: unknown) => (err as { rpcCode?: number }).rpcCode === -32601;

const parseTime = (value: unknown): number | null => {
  const ms = typeof value === 'number' ? (value < 1e10 ? value * 1000 : value) : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : null;
};

/**
 * The available ones in Codex's list, each with its expiry, Codex's title (left out when it could not go
 * up as it is: too long, or anything that looks private) and its kind. No list (`null`): only a count.
 */
function listOf(credits: unknown, keys: { expiresAt: string; type: string; codex: string }): ResetCreditItem[] | undefined {
  if (!Array.isArray(credits)) return undefined;
  return credits
    .filter((c): c is Record<string, unknown> => typeof c === 'object' && c !== null && c.status === 'available')
    // The server takes 50 (core ResetCreditReportSchema): one more would fail the whole sync; the rest read as 나머지 N개.
    .slice(0, 50)
    .map((c) => {
      const text = (value: unknown, max: number) => {
        const t = typeof value === 'string' ? value.trim().slice(0, max) : '';
        return t && isSensitiveDataFree(t) ? t : null;
      };
      return { expiresAt: parseTime(c[keys.expiresAt]), title: text(c.title, 80), description: text(c.description, 160), type: c[keys.type] === keys.codex ? 'codex' : 'unknown' };
    });
}

const soonest = (list: ResetCreditItem[] | undefined): number | null => {
  const times = (list ?? []).map((c) => c.expiresAt).filter((t): t is number => t !== null);
  return times.length > 0 ? Math.min(...times) : null;
};

/** `account/rateLimits/read`'s `rateLimitResetCredits` and `accountId` → numbers and the account's card key. */
export function parseAppServerCredits(raw: unknown, userId?: unknown): CodexCredits | null {
  const r = raw as { accountId?: unknown; rateLimitResetCredits?: { availableCount?: unknown; credits?: unknown } | null } | null;
  const summary = r?.rateLimitResetCredits;
  // No account id, no card: the count is shown only where it surely belongs.
  if (typeof r?.accountId !== 'string' || !r.accountId || !summary) return null;
  const count = Number(summary.availableCount);
  if (!Number.isFinite(count) || count < 0) return null;
  const list = listOf(summary.credits, { expiresAt: 'expiresAt', type: 'resetType', codex: 'codexRateLimits' });
  const userKey = userKeyOf(userId);
  return { accountKey: accountKeyFor('chatgpt', r.accountId), ...(userKey ? { userKey } : {}), available: Math.floor(count), expiresAt: soonest(list), ...(list ? { list } : {}) };
}

/** Who the app server is signed in as, in the session that will spend: its account and, from `account/read`, its person. */
async function appServerWho(call: AppServerCall): Promise<CodexWho | null> {
  const limits = (await call('account/rateLimits/read', { excludeResetCreditDetails: true })) as { accountId?: unknown } | null;
  if (typeof limits?.accountId !== 'string' || !limits.accountId) return null;
  const userKey = userKeyOf(((await call('account/read', { refreshToken: false }).catch(() => null)) as { userId?: unknown } | null)?.userId);
  return { accountKey: accountKeyFor('chatgpt', limits.accountId), ...(userKey ? { userKey } : {}) };
}

const APP_SERVER_OUTCOMES: Record<string, ResetOutcome> = { reset: 'reset', nothingToReset: 'nothing_to_reset', noCredit: 'no_credit', alreadyRedeemed: 'already_redeemed' };

// ---------------------------------------------------------------- chatgpt.com (what Codex and Orca use)

interface Login {
  accessToken: string;
  accountId: string;
  /** The person the token was issued to (its `chatgpt_user_id` claim). */
  userId?: string;
}

function tokenUserId(token: string): string | undefined {
  try {
    const auth = (JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<string, unknown>)['https://api.openai.com/auth'] as
      | { chatgpt_user_id?: unknown; user_id?: unknown }
      | undefined;
    const id = auth?.chatgpt_user_id ?? auth?.user_id;
    return typeof id === 'string' && id ? id : undefined;
  } catch {
    return undefined;
  }
}

const loginWho = (login: Login): CodexWho => {
  const userKey = userKeyOf(login.userId);
  return { accountKey: accountKeyFor('chatgpt', login.accountId), ...(userKey ? { userKey } : {}) };
};

function readLogin(deps: ResetCreditDeps): Login | null {
  try {
    const tokens = (JSON.parse(fs.readFileSync(path.join(codexHome(deps.homeDir, deps.env), 'auth.json'), 'utf8')) as { tokens?: { access_token?: unknown; account_id?: unknown } }).tokens;
    return typeof tokens?.access_token === 'string' && tokens.access_token && typeof tokens.account_id === 'string' && tokens.account_id
      ? { accessToken: tokens.access_token, accountId: tokens.account_id, userId: tokenUserId(tokens.access_token) }
      : null;
  } catch {
    return null;
  }
}

const whamHeaders = (login: Login) => ({
  authorization: `Bearer ${login.accessToken}`,
  'ChatGPT-Account-Id': login.accountId,
  'user-agent': 'ai-usage-cli',
  accept: 'application/json',
});

/** `GET wham/rate-limit-reset-credits` → numbers; the account is the one the login's header names. */
export function parseWhamCredits(raw: unknown, accountId: string): CodexCredits | null {
  const r = raw as { available_count?: unknown; credits?: unknown } | null;
  const credits = (Array.isArray(r?.credits) ? r.credits : []).filter((c): c is { status?: unknown; expires_at?: unknown } => typeof c === 'object' && c !== null);
  const available = typeof r?.available_count === 'number' ? r.available_count : credits.length > 0 || Array.isArray(r?.credits) ? credits.filter((c) => c.status === 'available').length : NaN;
  if (!Number.isFinite(available) || available < 0) return null;
  const list = listOf(r?.credits, { expiresAt: 'expires_at', type: 'reset_type', codex: 'codex_rate_limits' });
  return { accountKey: accountKeyFor('chatgpt', accountId), available: Math.floor(available), expiresAt: soonest(list), ...(list ? { list } : {}) };
}

const WHAM_OUTCOMES: Record<string, ResetOutcome> = { reset: 'reset', nothing_to_reset: 'nothing_to_reset', no_credit: 'no_credit', already_redeemed: 'already_redeemed' };

// ---------------------------------------------------------------- the two roads

async function readOn(road: ResetRoad, deps: ResetCreditDeps): Promise<CodexCredits | null> {
  if (road === 'app_server') {
    const run = deps.runAppServer ?? defaultRunAppServer(deps);
    return run(async (call) => {
      try {
        const limits = await call('account/rateLimits/read', {});
        const account = (await call('account/read', { refreshToken: false }).catch(() => null)) as { userId?: unknown } | null;
        return parseAppServerCredits(limits, account?.userId);
      } catch (err) {
        if (isMissingMethod(err)) throw new NoAppServer('app_server_too_old');
        throw err;
      }
    });
  }
  const login = readLogin(deps);
  if (!login) return null;
  const res = await (deps.fetchImpl ?? fetch)(WHAM, { headers: whamHeaders(login), signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`http_${res.status}`);
  const credits = parseWhamCredits(await res.json(), login.accountId);
  return credits && { ...credits, ...loginWho(login) };
}

/**
 * The app server first. What it leaves out (an expiry) comes from the other road, as Orca does. An app
 * server that does not know reset credits at all (no count, no account) is not the road a use goes on:
 * the count and the use both come from the other road.
 */
async function read(deps: ResetCreditDeps): Promise<{ road: ResetRoad; credits: CodexCredits | null }> {
  let road: ResetRoad = 'app_server';
  let own: CodexCredits | null = null;
  try {
    own = await readOn('app_server', deps);
  } catch (err) {
    if (!(err instanceof NoAppServer)) throw err;
    road = 'wham';
  }
  if (own && (own.available === 0 || own.expiresAt !== null)) return { road, credits: own };
  if (!own) return { road: 'wham', credits: await readOn('wham', deps) };
  const other = await readOn('wham', deps).catch(() => null);
  return { road, credits: other && sameWho(other, own) ? { ...own, expiresAt: other.expiresAt, ...(other.list ? { list: other.list } : {}) } : own };
}

/**
 * Codex was not asked: someone else is signed in (`mismatch`), this app server cannot spend one
 * (`unsupported`), or the request was handed out longer ago than RESET_FRESH_MS (`stale`: the PC slept).
 */
type NotAsked = { notAsked: 'mismatch' | 'unsupported' | 'stale' };

/**
 * Spends one with `key`, but only after checking, in the same app server session (or with the same
 * login), that the one signed in is `want`: a login changed since the count was read never pays. And
 * only while the request is fresh (`since`, checked last): one held through a sleep may have been closed
 * on the server and another taken for the account. Throws when Codex was asked and did not say.
 */
async function consumeOn(road: ResetRoad, key: string, want: { accountKey: string; userKey?: string | null }, deps: ResetCreditDeps, since: () => number): Promise<{ outcome: ResetOutcome } | NotAsked> {
  if (road === 'app_server') {
    const run = deps.runAppServer ?? defaultRunAppServer(deps);
    return run(async (call) => {
      if (!sameWho(await appServerWho(call), want)) return { notAsked: 'mismatch' as const };
      if (since() >= RESET_FRESH_MS) return { notAsked: 'stale' as const };
      let res: { outcome?: unknown } | null;
      try {
        res = (await call('account/rateLimitResetCredit/consume', { idempotencyKey: key })) as { outcome?: unknown } | null;
      } catch (err) {
        if (isMissingMethod(err)) return { notAsked: 'unsupported' as const };
        throw err;
      }
      const outcome = APP_SERVER_OUTCOMES[String(res?.outcome)];
      if (!outcome) throw new Error('unknown_outcome');
      return { outcome };
    });
  }
  const login = readLogin(deps);
  if (!login || !sameWho(loginWho(login), want)) return { notAsked: 'mismatch' };
  if (since() >= RESET_FRESH_MS) return { notAsked: 'stale' };
  const res = await (deps.fetchImpl ?? fetch)(`${WHAM}/consume`, {
    method: 'POST',
    headers: { ...whamHeaders(login), 'content-type': 'application/json' },
    body: JSON.stringify({ redeem_request_id: key }),
    signal: AbortSignal.timeout(CONSUME_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`http_${res.status}`);
  const outcome = WHAM_OUTCOMES[String(((await res.json()) as { code?: unknown } | null)?.code)];
  if (!outcome) throw new Error('unknown_outcome');
  return { outcome };
}

/** This PC's Codex account's reset credits, or why not (never a 0 standing in for "could not read"). */
export async function readCodexResetCredits(deps: ResetCreditDeps): Promise<ResetCreditReport | { reason: string }> {
  try {
    const { credits } = await read(deps);
    if (!credits) return { reason: 'no_account' };
    return { providerGroup: RESET_CREDIT_GROUP, ...credits, checkedAt: Math.round((deps.nowMs ?? Date.now)()) };
  } catch (err) {
    return { reason: (err as Error).message.slice(0, 60) || 'read_failed' };
  }
}

// ---------------------------------------------------------------- one use, at most once

/**
 * One use this PC was asked for, by its key: what road it went on, how it ended once known, and whether
 * the server has that answer. It outlives the process, so a restart still owes the server its answers.
 */
interface Attempt {
  id: string;
  road?: ResetRoad;
  at: number;
  outcome?: ResetOutcome;
  reported?: true;
}

const ledgerFile = (homeDir: string) => path.join(homeDir, '.ai-usage-widget', 'reset-credit-attempts.json');

function readLedger(homeDir: string): Attempt[] {
  try {
    const raw = JSON.parse(fs.readFileSync(ledgerFile(homeDir), 'utf8')) as { v?: unknown; attempts?: unknown };
    return raw.v === 1 && Array.isArray(raw.attempts) ? (raw.attempts as Attempt[]) : [];
  } catch {
    return [];
  }
}

/** Written before Codex is asked, so a crash in between asks again with the same key, never a new one. */
function writeLedger(homeDir: string, attempt: Attempt): void {
  const attempts = [attempt, ...readLedger(homeDir).filter((a) => a.id !== attempt.id)].slice(0, 50);
  fs.mkdirSync(path.dirname(ledgerFile(homeDir)), { recursive: true, mode: 0o700 });
  fs.writeFileSync(ledgerFile(homeDir), JSON.stringify({ v: 1, attempts }), { mode: 0o600 });
}

/**
 * The ids the server still needs an answer for (an open ask, or an answer it never got), from the last
 * day: the PC keeps asking for them even with no credit left.
 */
export function owedResetAttempts(homeDir: string, nowMs: number): string[] {
  return readLedger(homeDir)
    .filter((a) => nowMs - a.at < RESET_REDELIVER_MS && (!a.outcome || !a.reported))
    .map((a) => a.id);
}

/** The server has this id's answer. */
export function markResetReported(homeDir: string, id: string): void {
  const attempt = readLedger(homeDir).find((a) => a.id === id);
  if (attempt?.outcome) writeLedger(homeDir, { ...attempt, reported: true });
}

export interface ResetRequest {
  /** The confirmation's id from the screen: Codex's idempotency key. */
  id: string;
  accountKey: string;
  /** The person whose count it was, when known: the one signed in must be the same. */
  userKey?: string | null;
  /** The soonest expiry the person saw, to tell an expired credit from none. */
  expiresAt: number | null;
  /** The server still lets a first try start (the PC took it in time). */
  mayStart: boolean;
}

export interface ResetResult {
  outcome: ResetOutcome;
  /** The count read again after the use, when it could be. */
  credits?: ResetCreditReport;
  /**
   * Codex was asked and did not say (a lost answer, a timeout, a word it never used before): it may have
   * spent one. Not an answer for the screen, which would offer to try again with a new key; the PC asks
   * again with the same key until Codex says.
   */
  unknown?: true;
}

/**
 * Spends one reset credit of `request.accountKey`'s account, at most once per `request.id`:
 * - An id this PC already answered is answered again from the ledger, without asking Codex.
 * - An id it started but has no answer for (a crash, a lost reply) is asked again on the same road
 *   with the same key: Codex keeps one use per key.
 * - A new id is checked first: the PC must be signed in to that same account and the count read there.
 * After a reset the count is read again until it moves, and goes back with the outcome.
 */
export async function useCodexResetCredit(request: ResetRequest, deps: ResetCreditDeps): Promise<ResetResult> {
  const now = deps.nowMs ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const since = deps.sinceHandedOut ?? sleepStopwatch();
  const known = readLedger(deps.homeDir).find((a) => a.id === request.id);
  if (known?.outcome) return { outcome: known.outcome };
  // Every answer is kept, so one the server never got is sent again after a restart (owedResetAttempts).
  const settle = (outcome: ResetOutcome, road?: ResetRoad): ResetResult => {
    writeLedger(deps.homeDir, { id: request.id, ...(road ? { road } : {}), at: Math.round(now()), outcome });
    return { outcome };
  };
  const want = { accountKey: request.accountKey, userKey: request.userKey };

  let road: ResetRoad;
  let before: CodexCredits | null = null;
  if (known?.road) road = known.road;
  else {
    if (!request.mayStart) return settle('failed');
    let current: Awaited<ReturnType<typeof read>>;
    try {
      current = await read(deps);
    } catch {
      return settle('failed');
    }
    road = current.road;
    before = current.credits;
    // Another account or person signed in on this PC now (or none): nothing is spent on it.
    if (!before || !sameWho(before, want)) return settle('account_changed', road);
    if (before.available === 0) return settle(request.expiresAt !== null && request.expiresAt <= now() ? 'expired' : 'no_credit', road);
    writeLedger(deps.homeDir, { id: request.id, road, at: Math.round(now()) });
  }

  let asked: Awaited<ReturnType<typeof consumeOn>>;
  try {
    asked = await consumeOn(road, request.id, want, deps, since);
  } catch {
    // Not known whether it was spent: the ledger keeps the attempt open for an ask with the same key.
    return { outcome: 'failed', unknown: true };
  }
  if ('notAsked' in asked) {
    // A first try asked nothing: nothing was spent (one too late, like one taken late, is not started).
    // A retry's first ask may have spent one on the account it was for; it waits, open, until that
    // account is signed in again, or the server hands it out again, and asks with the same key.
    if (known) return { outcome: 'failed', unknown: true };
    return settle(asked.notAsked === 'mismatch' ? 'account_changed' : 'failed', road);
  }
  let outcome = asked.outcome;
  if (outcome === 'no_credit' && request.expiresAt !== null && request.expiresAt <= now()) outcome = 'expired';
  settle(outcome, road);

  let after: CodexCredits | null = null;
  for (const wait of outcome === 'reset' ? REREAD_DELAYS_MS : [0]) {
    if (wait > 0) await sleep(wait);
    after = await readOn(road, deps).catch(() => null);
    if (!after || !before || after.available < before.available) break;
  }
  return {
    outcome,
    ...(after && sameWho(after, want) ? { credits: { providerGroup: RESET_CREDIT_GROUP, ...after, checkedAt: Math.round(now()) } } : {}),
  };
}
