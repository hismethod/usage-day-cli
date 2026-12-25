import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ALL_ACCOUNTS_KEY, resetMark, type HourlyTokenBucket, type IngestPayload, type ModelDayTokens } from '@ai-usage-widget/core';
import type { OffList } from '@ai-usage-widget/collectors-local';
import type { TerminalLimit } from './terminal.js';

/**
 * What this PC last got the server to store, so a 5-minute sync sends only the hours that changed.
 *
 * Every hourly bucket of the last 30 days used to go out on every sync: about 280k written rows a
 * day for one person, over D1's free 100k. Now the first sync (and `--full`, and one a day as a
 * self-heal) sends everything; the rest send the buckets whose numbers differ from what was last
 * accepted, usually the current hour or two. The token totals in each snapshot still go every time.
 *
 * Kept in `~/.ai-usage-widget/sync-state.json` (mode 0600). No credentials or user-supplied names.
 */
export interface SyncState {
  version: 1;
  /** Which server and token these marks are for: a new pair starts over with a full send. */
  target: string;
  lastFullAt: number;
  /** Per stream (device · source · account): hour start (ms) -> fingerprint the server accepted. */
  sent: Record<string, Record<string, string>>;
  /** Per local tool (provider · source · group): the account key its tokens went under when Orca last answered. */
  tokenKeys?: Record<string, string>;
  /** `limitsSignature` of the last accepted push, and when it went. */
  limits?: string;
  pushedAt?: number;
  /** Same lifecycle as the PC link, including Mac and Windows app sign-out. */
  terminal?: TerminalLimit[];
  /** Per stream: `day model` -> fingerprint of the model day the server accepted (#252). */
  models?: Record<string, Record<string, string>>;
  /** When model days last went. */
  modelsAt?: number;
  /** What its owner removed, as the server last said it (off.ts). Absent: never heard from this server. */
  off?: OffList;
  /** When the server last had this PC send everything again (`resend`). */
  resentAt?: number;
}

/** `resend` from a server is taken at most this often: the daily full send catches the rest. */
export const RESEND_EVERY_MS = 3600_000;

/** A full send at least this often, in case the server lost rows (restore, account re-added). */
export const FULL_RESYNC_MS = 24 * 3600_000;

/**
 * A live round whose limits read as they did at the last push sends nothing, but one at least this
 * often goes anyway: it says the PC is still there, so the dashboard's time of the readings stays recent.
 */
export const ALIVE_EVERY_MS = 15 * 60_000;

/**
 * Each model's day totals go at most this often, the changed ones only (#252): the dashboard reads
 * days, and an hour keeps the rows written per person small.
 */
export const MODEL_DAYS_EVERY_MS = 3600_000;

/** What a push shows besides its hours, without reading times and with reset times as the screens tell them apart. */
export function limitsSignature(payload: IngestPayload): string {
  const shown = payload.snapshots.map(({ updatedAt: _at, hourlyBuckets: _hours, modelDays: _models, ...s }) => ({
    ...s,
    windows: s.windows.map((w) => ({ ...w, resetsAt: resetMark(w) })),
  }));
  // A reset credit spent or granted is news too (#246); the time it was read is not.
  const credits = payload.resetCredits?.map(({ checkedAt: _at, ...c }) => c);
  return crypto.createHash('sha256').update(JSON.stringify(credits?.length ? { shown, credits } : shown)).digest('hex').slice(0, 16);
}

/** Whether a push now would only repeat the last one, recently enough that the PC need not say it is still here. */
export function limitsUnchanged(state: SyncState | null, payload: IngestPayload, nowMs: number): boolean {
  return state?.limits === limitsSignature(payload) && nowMs - (state.pushedAt ?? 0) < ALIVE_EVERY_MS;
}

export function syncStatePath(homeDir: string): string {
  return path.join(homeDir, '.ai-usage-widget', 'sync-state.json');
}

/** Opaque: the state file must not become a second copy of the token. */
export function syncTarget(server: string, token: string | undefined): string {
  return crypto.createHash('sha256').update(`${server.replace(/\/+$/, '')}\n${token ?? ''}`).digest('hex').slice(0, 16);
}

export function readSyncState(file: string): SyncState | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as SyncState;
    return raw?.version === 1 && typeof raw.target === 'string' && raw.sent && typeof raw.sent === 'object' ? raw : null;
  } catch {
    return null;
  }
}

export function writeSyncState(file: string, state: SyncState): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

function streamKey(deviceId: string, s: IngestPayload['snapshots'][number]): string {
  return [deviceId, s.providerId, s.sourceType, s.accountKey ?? ''].join('|');
}

function fingerprint(b: HourlyTokenBucket): string {
  return [b.inputTokens, b.outputTokens, b.cacheTokens ?? 0, b.totalTokens, b.estimatedCostUsd ?? '', b.costBasis].join('|');
}

const modelDayId = (m: ModelDayTokens) => `${m.day} ${m.model}`;
const modelFingerprint = (m: ModelDayTokens) => [m.inputTokens, m.outputTokens, m.cacheTokens ?? 0, m.totalTokens, m.estimatedCostUsd ?? ''].join('|');

type Snapshot = IngestPayload['snapshots'][number];
const tokenStream = (s: Snapshot) => [s.providerId, s.sourceType, s.providerGroup ?? ''].join('|');
const carriesTokens = (s: Snapshot) => Boolean(s.tokens?.length || s.hourlyBuckets?.length);
/** This PC's Antigravity logs (`tokenStream` of collectors-local antigravity.ts): agy's limits borrow its key (#257). */
export const ANTIGRAVITY_TOKEN_STREAM = 'antigravity|cli|antigravity';

/**
 * Orca decides whose a PC's tokens are (several Claude accounts share one log folder: "All
 * accounts"; Antigravity's account is known only to Orca). On a sync where Orca does not answer,
 * the tools alone would file the same logs under another key and resend every hour under it
 * (2026-11-28: one such sync doubled a week of tokens). That sync keeps the keys Orca last gave;
 * the tool's own limits stay on its login's card. A sync where Orca answered records its keys,
 * except that a log once filed under "All accounts" stays there: Orca leaves out an account whose
 * limits did not load this time, and "one account" would move the PC's whole history to it and
 * back (2026-11-30, item 57). Nor does a tool whose service Orca stopped listing move to the
 * default card when the tool cannot name the account itself: Orca 1.4.280 dropped Antigravity and
 * its tokens left the account's limits card (#257).
 * A round Orca answered with the account agy is signed in to (`antigravityKey`, where agy's limits
 * went) files this PC's Antigravity tokens under it too and remembers it: one PC has one agy sign-in,
 * so its tokens and limits share a card (#257). A round Orca did not answer changes no key (review B-1).
 * shortcut: a PC that really drops to one account keeps "All accounts", and an account removed from
 * Orca keeps its tokens; reconnecting resets both.
 */
export function keepTokenKeys(
  payload: IngestPayload,
  state: SyncState | null,
  orca: 'answered' | 'down' | 'off',
  antigravityKey?: string,
): { payload: IngestPayload; tokenKeys: Record<string, string> } {
  const remembered = state?.tokenKeys ?? {};
  if (orca === 'off') return { payload, tokenKeys: remembered };
  const listed = new Set(payload.snapshots.filter((s) => s.sourceType === 'orca_plugin').map((s) => s.providerGroup ?? s.providerId));
  const pinned = (s: Snapshot) => orca === 'answered' && antigravityKey !== undefined && tokenStream(s) === ANTIGRAVITY_TOKEN_STREAM;
  const snapshots = payload.snapshots.flatMap((s): Snapshot[] => {
    const key = pinned(s) ? antigravityKey : remembered[tokenStream(s)];
    // The key given now stands when Orca listed the service, or the tool knows its own account. All
    // accounts holds, except for Antigravity: one agy sign-in per PC, and the collector says each round
    // whether Orca's saved accounts make it several (#319).
    const follow = !pinned(s) && orca === 'answered' && (key !== ALL_ACCOUNTS_KEY || tokenStream(s) === ANTIGRAVITY_TOKEN_STREAM) && (listed.has(s.providerGroup ?? s.providerId) || s.accountKey !== undefined);
    if (key === undefined || follow) return [s];
    if (!carriesTokens(s) || key === (s.accountKey ?? '')) return [s];
    const { tokens, hourlyBuckets, modelDays, accountKey: _key, accountLabel: _label, planLabel: _plan, balance: _balance, ...common } = s;
    const tokensOnly: Snapshot = {
      ...common,
      windows: [],
      ...(tokens ? { tokens } : {}),
      ...(hourlyBuckets ? { hourlyBuckets } : {}),
      ...(modelDays ? { modelDays } : {}),
      ...(key ? { accountKey: key } : {}),
      ...(key === ALL_ACCOUNTS_KEY ? { accountLabel: 'All accounts' } : {}),
    };
    if (s.windows.length === 0 && !s.balance) return [tokensOnly];
    const { tokens: _t, hourlyBuckets: _h, modelDays: _m, ...limitsOnly } = s;
    return [tokensOnly, limitsOnly];
  });
  if (orca === 'down') return { payload: { ...payload, snapshots }, tokenKeys: remembered };
  const tokenKeys = { ...remembered };
  for (const s of snapshots) {
    if (s.sourceType !== 'orca_plugin' && carriesTokens(s)) tokenKeys[tokenStream(s)] = s.accountKey ?? '';
  }
  return { payload: { ...payload, snapshots }, tokenKeys };
}

export interface PushPlan {
  payload: IngestPayload;
  full: boolean;
  /** Hourly buckets in the planned payload, out of `totalBuckets` collected. */
  bucketsSent: number;
  totalBuckets: number;
  /** Model days are in it (all, or the changed ones): a push between MODEL_DAYS_EVERY_MS leaves them out. */
  models: boolean;
}

/** The payload to push now: everything, or only the hours that changed since the last accepted push. */
export function planPush(
  payload: IngestPayload,
  state: SyncState | null,
  opts: { target: string; nowMs: number; forceFull?: boolean },
): PushPlan {
  const totalBuckets = payload.snapshots.reduce((n, s) => n + (s.hourlyBuckets?.length ?? 0), 0);
  const full =
    Boolean(opts.forceFull) || !state || state.target !== opts.target || opts.nowMs - state.lastFullAt >= FULL_RESYNC_MS;
  if (full) return { payload, full, bucketsSent: totalBuckets, totalBuckets, models: true };

  const models = opts.nowMs - (state.modelsAt ?? 0) >= MODEL_DAYS_EVERY_MS;
  let bucketsSent = 0;
  const snapshots = payload.snapshots.map((snapshot) => {
    const { hourlyBuckets, modelDays, ...rest } = snapshot;
    const sent = state.sent[streamKey(payload.deviceId, snapshot)] ?? {};
    const changed = (hourlyBuckets ?? []).filter((b) => sent[String(b.hourStartMs)] !== fingerprint(b));
    bucketsSent += changed.length;
    const sentModels = state.models?.[streamKey(payload.deviceId, snapshot)] ?? {};
    const changedModels = models ? (modelDays ?? []).filter((m) => sentModels[modelDayId(m)] !== modelFingerprint(m)) : [];
    return {
      ...rest,
      ...(changed.length > 0 ? { hourlyBuckets: changed } : {}),
      ...(changedModels.length > 0 ? { modelDays: changedModels } : {}),
    };
  });
  return { payload: { ...payload, snapshots }, full, bucketsSent, totalBuckets, models };
}

/**
 * After the server accepted a push: it now holds every bucket of `collected` (the unchanged ones
 * were already there). Hours that aged out of the collection drop out of the state too.
 */
export function recordPush(
  state: SyncState | null,
  collected: IngestPayload,
  opts: { target: string; nowMs: number; full: boolean; tokenKeys?: Record<string, string>; models?: boolean; off?: OffList; resend?: boolean },
): SyncState {
  const sameTarget = state?.target === opts.target;
  const before = sameTarget ? state : null;
  const off = opts.off ?? before?.off;
  // The server deleted what it had of a removed service, and these marks still say it is there: once one is
  // back (or the server found nothing where a changed hour went), everything goes with the next push.
  const back = (before?.off ?? []).some((o) => !off?.includes(o));
  const resend = Boolean(opts.resend) && !opts.full && opts.nowMs - (before?.resentAt ?? 0) >= RESEND_EVERY_MS;
  const sent: SyncState['sent'] = sameTarget && !opts.full ? { ...state!.sent } : {};
  for (const snapshot of collected.snapshots) {
    if (!snapshot.hourlyBuckets) continue;
    sent[streamKey(collected.deviceId, snapshot)] = Object.fromEntries(
      snapshot.hourlyBuckets.map((b) => [String(b.hourStartMs), fingerprint(b)]),
    );
  }
  // Model days the push left out (not yet due) are not the server's yet: their marks stay as they were.
  const modelsSent = opts.full || opts.models;
  const models: Record<string, Record<string, string>> = sameTarget && !opts.full ? { ...state!.models } : {};
  for (const snapshot of modelsSent ? collected.snapshots : []) {
    if (!snapshot.modelDays) continue;
    models[streamKey(collected.deviceId, snapshot)] = Object.fromEntries(snapshot.modelDays.map((m) => [modelDayId(m), modelFingerprint(m)]));
  }
  return {
    version: 1,
    target: opts.target,
    lastFullAt: back || resend ? 0 : opts.full ? opts.nowMs : (state?.lastFullAt ?? opts.nowMs),
    sent,
    limits: limitsSignature(collected),
    pushedAt: opts.nowMs,
    models,
    ...(modelsSent ? { modelsAt: opts.nowMs } : state?.modelsAt !== undefined ? { modelsAt: state.modelsAt } : {}),
    ...((opts.tokenKeys ?? state?.tokenKeys) ? { tokenKeys: opts.tokenKeys ?? state?.tokenKeys } : {}),
    ...(off ? { off } : {}),
    ...(resend ? { resentAt: opts.nowMs } : before?.resentAt ? { resentAt: before.resentAt } : {}),
  };
}
