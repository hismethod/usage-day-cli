import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {
  ALL_ACCOUNTS_KEY,
  IngestPayloadSchema,
  getSystemTimezone,
  getSystemTzOffsetMinutes,
  resolveTimezoneContext,
  type CollectorResult,
  type IngestPayload,
  type ProviderSnapshot,
  type ResetCreditReport,
  type TimezoneOptions,
  type UsageWindow,
} from '@ai-usage-widget/core';
import { collectAntigravityLocal } from './antigravity.js';
import { appDataDir } from './fs-utils.js';
import { collectClaudeCodeLocal, type LocalCollectorOptions } from './claude-code.js';
import { collectCodexLocal } from './codex.js';
import { collectGeminiLocal } from './gemini-local.js';
import { readOrcaAccounts } from './orca-accounts.js';
import { AGY_CONFIRMED_FOR_MS, AGY_READ_EVERY_MS, AGY_SEND_FOR_MS, readAgyState, readAgyUsage, writeAgyState, type AgyUsageDeps, type Probe } from './antigravity-usage.js';
import { clineTaskDirs, collectClineLocal, collectOpenCodeLocal } from './other-tools.js';
import {
  claudeConfigs,
  codexHome,
  readClaudeCodeLogin,
  readClaudeTeamPlans,
  readCodexLogin,
  readOwnLoginIds,
  withClaudeTeamPlans,
} from './native-limits.js';
import { readCodexResetCredits } from './codex-reset-credits.js';
import { isOff, withoutOff, type OffList } from './off.js';

/** How often the live sync reads Codex reset credits (it starts Codex's app server): its idle limits pace. */
export const RESET_CREDIT_READ_MS = 10 * 60_000;

export const LOCAL_COLLECTOR_PROVIDERS = [
  'claude_code',
  'codex',
  'gemini',
  'antigravity',
  'opencode',
  'cline',
] as const;

export type LocalCollectorProviderId = (typeof LOCAL_COLLECTOR_PROVIDERS)[number];

export interface CollectAllLocalOptions extends TimezoneOptions {
  homeDir?: string;
  nowMs?: number;
  providers?: LocalCollectorProviderId[];
  /** Removed on the dashboard (off.ts): a service that is off is not read here; collectMachine sends nothing of either. */
  off?: OffList;
  deviceId?: string;
  /** Which account of each service this machine's logs belong to (an alias, never an email). */
  accountKey?: string;
  accountLabel?: string;
  /**
   * Ask Claude and ChatGPT for live limits with this machine's own Claude Code / Codex login.
   * Default: on for the real home folder, off for `--home <fixture>` (whose Keychain is not its own).
   */
  liveLimits?: boolean;
  /** `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `XDG_DATA_HOME`. Default: `process.env` for the real home only. */
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  readKeychain?: (service: string) => Promise<string | null>;
  /** Services whose live limits already came from elsewhere (Orca): no Keychain read, no request. */
  skipLiveLimitsFor?: string[];
  /**
   * The live sync's rounds between limit refreshes: `refresh: false` reuses what the last refresh
   * got (the logins' limits, Orca's accounts) and only reads new log lines; `true` asks again and
   * remembers the answer here.
   */
  limits?: { refresh: boolean; memo: LimitsMemo };
}

/** What a limit refresh got, for the rounds in between. */
export interface LimitsMemo {
  logins?: LocalCollectorOptions['logins'];
  orca?: CollectorResult[];
  /** Claude Code's Team plan kinds (readClaudeTeamPlans), read again with the limits. */
  claudeTeamPlans?: Map<string, string>;
  /**
   * Codex reset credits (#246): read only once the server said its owner has them on (`on`), every
   * RESET_CREDIT_READ_MS or at once when `due`. A failed read keeps the last count with its old time,
   * so the screens can say how old it is rather than show a 0. The answers the server still needs are in
   * the attempts file (codex-reset-credits owedResetAttempts), not here: they outlive the process.
   */
  resetCredit?: { on: boolean; reports?: ResetCreditReport[]; readAt?: number; due?: boolean };
  /** The account agy is signed in to, as Orca tells it, and whether Orca has Antigravity's limits in hand: same refresh as `orca`. */
  orcaAntigravity?: { accountKey: string; accountAliases?: string[] };
  orcaHasAntigravity?: boolean;
  /** How many Antigravity accounts Orca has saved: more than one, this PC's logs may be any of them (#319). */
  orcaAntigravitySaved?: number;
  /**
   * The server's answer about reading Antigravity's limits from agy (#257), asked just before a read
   * would be due (cli agy-switch.ts): on from `since`, or off (0), and when it answered. agy runs only
   * on a fresh "on" (review B1); everything else about it lives in the PC's state file (agy-usage.json).
   */
  agy?: { since: number; confirmedAt: number };
  /** What its owner removed, asked before any push got through (cli off.ts): the last list, if one came, and when. */
  off?: { askedAt: number; list?: OffList };
}

export interface LocalCollectionBundle {
  collectedAt: number;
  payload: IngestPayload;
  results: CollectorResult[];
  /**
   * The account agy's Antigravity limits went under this round, when one named it (Orca, or the name
   * given this PC): this PC's Antigravity tokens go under it too (cli keepTokenKeys), so one PC's
   * tokens and limits share a card (#257). Without one, both go keyless and the server files them on
   * the card this PC filled before (repository.ts resolveAccounts).
   */
  antigravityKey?: string;
}

export function createAnonymousDeviceId(
  seed = `${os.hostname()}:${os.platform()}:${os.arch()}`,
): string {
  const digest = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 12);
  return `dev-${digest}`;
}

/** Claude Code's Team plan kinds, read with each limit refresh and kept for the rounds between. */
function teamPlans(options: CollectAllLocalOptions, homeDir: string, env: Record<string, string | undefined>): Map<string, string> {
  const memo = options.limits?.memo;
  if (memo?.claudeTeamPlans && !options.limits!.refresh) return memo.claudeTeamPlans;
  const plans = isOff(options.off, 'claude') ? new Map<string, string>() : readClaudeTeamPlans(homeDir, env);
  if (memo) memo.claudeTeamPlans = plans;
  return plans;
}

export async function collectAllLocal(
  options: CollectAllLocalOptions = {},
): Promise<LocalCollectionBundle> {
  const homeDir = options.homeDir ?? os.homedir();
  const realHome = path.resolve(homeDir) === path.resolve(os.homedir());
  const nowMs = options.nowMs ?? Date.now();
  const providers = (options.providers ?? [...LOCAL_COLLECTOR_PROVIDERS]).filter((id) => !isOff(options.off, id));

  const tzCtx = resolveTimezoneContext(nowMs, {
    timezone: options.timezone ?? (options.tzOffsetMinutes === undefined ? getSystemTimezone() : undefined),
    tzOffsetMinutes:
      options.tzOffsetMinutes ??
      (options.timezone === undefined ? getSystemTzOffsetMinutes(nowMs) : undefined),
    todayStartMs: options.todayStartMs,
  });

  const collectorOptions: LocalCollectorOptions = {
    homeDir,
    nowMs,
    timezone: tzCtx.timezone,
    tzOffsetMinutes: tzCtx.tzOffsetMinutes,
    todayStartMs: tzCtx.todayStartMs,
    env: options.env ?? (realHome ? process.env : {}),
    liveLimits: options.liveLimits ?? realHome,
    fetchImpl: options.fetchImpl,
    readKeychain: options.readKeychain,
  };

  const memo = options.limits && !options.limits.refresh ? options.limits.memo : undefined;
  if (collectorOptions.liveLimits && memo?.logins) {
    collectorOptions.logins = memo.logins;
  } else if (collectorOptions.liveLimits) {
    const login = { homeDir, nowMs, env: collectorOptions.env ?? {}, fetchImpl: options.fetchImpl, readKeychain: options.readKeychain };
    const skip = new Set(options.skipLiveLimitsFor ?? []);
    const [claude, codex] = await Promise.all([
      providers.includes('claude_code') && !skip.has('claude') ? readClaudeCodeLogin(login) : {},
      providers.includes('codex') && !skip.has('chatgpt') ? readCodexLogin(login) : {},
    ]);
    collectorOptions.logins = { claude, codex };
    if (options.limits) options.limits.memo.logins = collectorOptions.logins;
  }

  const runners: Record<LocalCollectorProviderId, () => Promise<CollectorResult | CollectorResult[]>> = {
    claude_code: () => collectClaudeCodeLocal(collectorOptions),
    codex: () => collectCodexLocal(collectorOptions),
    gemini: () => collectGeminiLocal(collectorOptions),
    antigravity: () => collectAntigravityLocal(collectorOptions),
    opencode: () => collectOpenCodeLocal(collectorOptions),
    cline: () => collectClineLocal(collectorOptions),
  };

  const collected = (await Promise.all(providers.map((id) => runners[id]()))).flat();
  // One card per service on this PC: OpenCode's Claude tokens join Claude Code's account, if it has one.
  const groupKey = new Map<string, string>();
  for (const r of collected) {
    if (r.snapshot?.accountKey) groupKey.set(r.snapshot.providerGroup ?? r.snapshot.providerId, r.snapshot.accountKey);
  }
  const account = {
    ...(options.accountKey ? { accountKey: options.accountKey } : {}),
    ...(options.accountLabel ? { accountLabel: options.accountLabel } : {}),
  };
  const plans = teamPlans(options, homeDir, collectorOptions.env ?? {});
  const results = collected.map((r) => {
    if (!r.snapshot) return r;
    const key = groupKey.get(r.snapshot.providerGroup ?? r.snapshot.providerId);
    const [snapshot] = withClaudeTeamPlans([{ ...r.snapshot, ...(key ? { accountKey: key } : {}), ...account }], plans);
    return { ...r, snapshot: snapshot! };
  });
  const snapshots: ProviderSnapshot[] = results.flatMap((r) => (r.snapshot ? [r.snapshot] : []));

  const credits = options.limits?.memo.resetCredit;
  if (credits?.on && providers.includes('codex') && collectorOptions.liveLimits && (credits.due || nowMs - (credits.readAt ?? 0) >= RESET_CREDIT_READ_MS)) {
    const read = await readCodexResetCredits({ homeDir, env: collectorOptions.env ?? {}, nowMs: () => nowMs, fetchImpl: options.fetchImpl });
    Object.assign(credits, { readAt: nowMs, due: false });
    if ('accountKey' in read) credits.reports = [read];
    else if (read.reason === 'no_account') credits.reports = [];
  }

  const payload = IngestPayloadSchema.parse({
    schemaVersion: '1.1',
    deviceId: options.deviceId ?? createAnonymousDeviceId(),
    sentAt: Math.round(nowMs),
    timezone: tzCtx.timezone,
    tzOffsetMinutes: tzCtx.tzOffsetMinutes,
    todayStartMs: tzCtx.todayStartMs,
    snapshots,
    ...(credits?.on && credits.reports?.length ? { resetCredits: credits.reports } : {}),
  });

  return {
    collectedAt: Math.round(nowMs),
    payload,
    results,
  };
}

export {
  collectAntigravityLocal,
  collectClaudeCodeLocal,
  collectClineLocal,
  collectCodexLocal,
  collectGeminiLocal,
  collectOpenCodeLocal,
  type LocalCollectorOptions,
};
export { clineTaskDirs, modelServiceGroup } from './other-tools.js';
export { readHistory, type HistoryMonth } from './history.js';
export { isOff, withoutOff, type OffList } from './off.js';
export { forgetLogsNotReadSince, logsChangedSince, readLogsIncrementally } from './fs-utils.js';

/**
 * Folders an AI tool writes its usage logs into, existing or not: the live sync watches them to
 * send new tokens soon after they are written. Every round still reads every collector, so a
 * folder created later is picked up by the next limit refresh. Not those of a service that is off.
 */
export function localLogDirs(homeDir: string, env: Record<string, string | undefined> = process.env, off?: OffList): string[] {
  const codex = codexHome(homeDir, env);
  const on = (service: string, ...dirs: string[]) => (isOff(off, service) ? [] : dirs);
  return [
    ...on('claude', ...claudeConfigs(homeDir, env).map((config) => path.join(config.dir, 'projects'))),
    ...on('chatgpt', path.join(codex, 'sessions'), path.join(codex, 'archived_sessions')),
    // Antigravity's brain folders and Gemini CLI's chats
    ...(isOff(off, 'antigravity') && isOff(off, 'gemini') ? [] : [path.join(homeDir, '.gemini')]),
    ...on('antigravity', path.join(appDataDir(homeDir), 'orca', 'agy-sessions')), // Antigravity chats in Orca (antigravity.ts)
    path.join(env.XDG_DATA_HOME?.trim() || path.join(homeDir, '.local', 'share'), 'opencode', 'storage'),
    ...clineTaskDirs(homeDir),
  ];
}
export {
  LIVE_LIMITS_CACHE_TTL_MS,
  LIVE_LIMITS_MAX_BACKOFF_MS,
  claudeConfigs,
  claudePlanLabel,
  claudeTeamPlan,
  parseClaudeOauthUsage,
  readClaudeTeamPlans,
  parseCodexWhamUsage,
  readClaudeCodeLogin,
  readCodexLogin,
} from './native-limits.js';

export {
  codexCliCandidates,
  markResetReported,
  owedResetAttempts,
  parseAppServerCredits,
  parseWhamCredits,
  readCodexResetCredits,
  sleepStopwatch,
  useCodexResetCredit,
  type ResetCreditDeps,
  type ResetRequest,
  type ResetResult,
  type RunAppServer,
} from './codex-reset-credits.js';

export {
  collectOrcaAccounts,
  isOrcaCliAvailable,
  orcaCliCandidates,
  orcaAgyAccount,
  orcaHasAntigravity,
  parseOrcaAccountList,
  readOrcaAccounts,
  type CollectOrcaAccountsOptions,
} from './orca-accounts.js';
export {
  AGY_CONFIRMED_FOR_MS,
  AGY_READ_EVERY_MS,
  AGY_SEND_FOR_MS,
  AGY_STATUSES,
  AGY_USAGE_ARGS,
  agyCandidates,
  agySignIn,
  agyVersionOk,
  parseAgyUsage,
  readAgyState,
  readAgyUsage,
  runAgy,
  windowsCredentialListed,
  writeAgyState,
  type AgyRun,
  type AgyState,
  type AgyStatus,
  type AgyUsageDeps,
  type Probe,
} from './antigravity-usage.js';

export interface CollectMachineOptions extends CollectAllLocalOptions {
  /** Add the limits of every account Orca knows (default true). */
  includeOrca?: boolean;
  /** Stands in for `orca account list --json` (tests). */
  runOrcaAccountList?: () => Promise<string>;
  /** Stand in for running agy, for `security` / `osascript` / `cmdkey`, and for the system (tests). */
  runAgy?: AgyUsageDeps['run'];
  agyProbe?: Probe;
  agyPlatform?: NodeJS.Platform;
}

/**
 * Everything this machine can tell, ADE first: Orca's limits for every signed-in account when Orca
 * is installed, the live limits of the machine's own Claude Code and Codex logins for any service
 * Orca did not cover, and token counts from every AI tool's local logs (Orca has no tokens).
 * Used by the CLI and by a server running on the same machine, so both file the same numbers under
 * the same keys.
 *
 * No duplicate cards, per service (Claude, ChatGPT, Antigravity, Gemini):
 * - Orca reports the service: Orca owns its limits (it reads this machine's own login too, as
 *   "system-default", plus the other accounts). The native lookup is skipped altogether (no
 *   Keychain read, no request), and local snapshots keep tokens only. With one Orca account the
 *   tokens are that account's (its key). With several they belong to the PC: Orca links every
 *   Claude account's folder to ~/.claude/projects and the logs do not say which account served a
 *   request.
 * - Orca absent, or it has no account of the service: the native CLI login's limits stay on the
 *   local snapshot, keyed by that login's account (Claude: the organisation hash also used by the
 *   browser extension and Orca), so tokens and limits share one card.
 * - A name given by the person (`accountKey`) always wins for the tokens.
 */
export async function collectMachine(options: CollectMachineOptions = {}): Promise<LocalCollectionBundle> {
  const memo = options.limits?.memo;
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? (path.resolve(homeDir) === path.resolve(os.homedir()) ? process.env : {});
  // Orca turned off, or everything it reads removed: no Orca answer, as if it gave nothing (agy can still be asked, #257).
  const orca =
    options.includeOrca === false || ['claude', 'chatgpt', 'antigravity', 'gemini'].every((service) => isOff(options.off, service))
      ? { results: [], antigravity: undefined }
      : !options.limits?.refresh && memo?.orca
      ? { results: memo.orca, antigravity: memo.orcaAntigravity, hasAntigravity: memo.orcaHasAntigravity, antigravitySaved: memo.orcaAntigravitySaved }
      : await readOrcaAccounts({ nowMs: options.nowMs, runOrcaAccountList: options.runOrcaAccountList, ownLogins: readOwnLoginIds(homeDir, env, options.off) });
  if (memo) Object.assign(memo, { orca: orca.results, orcaAntigravity: orca.antigravity, orcaHasAntigravity: orca.hasAntigravity, orcaAntigravitySaved: orca.antigravitySaved });
  // Orca says only `Team`: Claude Code's own state file says which Team plan (#258).
  const plans = teamPlans(options, homeDir, env);
  const orcaResults = orca.results.map((r) => (r.snapshot ? { ...r, snapshot: withClaudeTeamPlans([r.snapshot], plans)[0]! } : r));
  const orcaSnapshots = orcaResults.flatMap((r) => (r.snapshot ? [r.snapshot] : []));
  const bundle = await collectAllLocal({
    ...options,
    skipLiveLimitsFor: [...new Set(orcaSnapshots.map((o) => o.providerGroup ?? o.providerId))],
  });

  const attribute = (s: ProviderSnapshot): ProviderSnapshot => {
    const accounts = orcaSnapshots.filter((o) => o.providerGroup === (s.providerGroup ?? s.providerId));
    if (accounts.length === 0) return s;
    const { planLabel: _plan, balance: _balance, accountKey: _key, accountLabel: _label, ...tokensOnly } = s;
    const local = { ...tokensOnly, windows: [] };
    if (options.accountKey) return { ...local, accountKey: options.accountKey, ...(s.accountLabel ? { accountLabel: s.accountLabel } : {}) };
    // Several accounts read on this PC share its logs. Orca reads one Antigravity account a round, so
    // there it is the accounts Orca has saved that can be several (#319).
    const several = accounts.length > 1 || ((s.providerGroup ?? s.providerId) === 'antigravity' && (orca.antigravitySaved ?? 0) > 1);
    if (several) return { ...local, accountKey: ALL_ACCOUNTS_KEY, accountLabel: 'All accounts' };
    return accounts[0]!.accountKey ? { ...local, accountKey: accounts[0]!.accountKey } : local;
  };
  // Antigravity's limits from agy, only where Orca has none in hand: one way per round (#257). On a
  // snapshot of their own (`antigravity_agy`), keyed by the account agy is signed in to and dated by
  // the reading, so the logs' snapshot keeps its tokens only and a failed read leaves the last value be.
  const agy = isOff(options.off, 'antigravity')
    ? undefined
    : await agyLimits(options, bundle.collectedAt, { has: orca.hasAntigravity === true, account: orca.antigravity });
  const agyResults: CollectorResult[] = agy
    ? [
        {
          providerId: 'antigravity_agy',
          sourceType: 'cli',
          status: 'ok',
          snapshot: {
            providerId: 'antigravity_agy',
            providerGroup: 'antigravity',
            ...(agy.accountKey ? { accountKey: agy.accountKey } : {}),
            ...(agy.accountAliases ? { accountAliases: agy.accountAliases } : {}),
            displayName: 'Antigravity',
            sourceType: 'cli',
            windows: agy.windows,
            updatedAt: agy.readAt,
          },
        },
      ]
    : [];
  // What was removed leaves last: until here an account of Orca's also says whose this PC's logs are.
  const results = [...bundle.results.map((r) => (r.snapshot ? { ...r, snapshot: attribute(r.snapshot) } : r)), ...agyResults, ...orcaResults].filter(
    (r) => !r.snapshot || withoutOff([r.snapshot], options.off).length > 0,
  );
  const { resetCredits, ...payload } = bundle.payload;
  const credits = resetCredits?.filter((c) => withoutOff([{ providerId: c.providerGroup, accountKey: c.accountKey }], options.off).length > 0);
  return {
    collectedAt: bundle.collectedAt,
    results,
    ...(agy?.accountKey ? { antigravityKey: agy.accountKey } : {}),
    payload: IngestPayloadSchema.parse({
      ...payload,
      ...(credits?.length ? { resetCredits: credits } : {}),
      snapshots: results.flatMap((r) => (r.snapshot ? [r.snapshot] : [])),
    }),
  };
}

/**
 * agy's reading for this round. Only the live sync reads it (never the one-off `collect`, a connect or
 * the server), only this machine's own home. A refresh round runs agy on a fresh "on" from the server,
 * while Orca has none in hand, once AGY_READ_EVERY_MS passed since the last run, which the state file
 * keeps across restarts and processes (review S2); a state file that cannot be written runs nothing
 * (review N2). A reading goes under the account it was read for: a name given this PC, else the
 * account Orca says agy is signed in to, else none, and the server puts it on the card this PC
 * filled before (one PC has one agy sign-in, #257). It is sent until it is AGY_SEND_FOR_MS old,
 * through failed reads and restarts (review S4), and not while Orca has it in hand.
 */
async function agyLimits(
  options: CollectMachineOptions,
  nowMs: number,
  orca: { has: boolean; account?: { accountKey: string; accountAliases?: string[] } },
): Promise<{ windows: UsageWindow[]; readAt: number; accountKey?: string; accountAliases?: string[] } | undefined> {
  const homeDir = options.homeDir ?? os.homedir();
  if (!options.limits || !(options.liveLimits ?? path.resolve(homeDir) === path.resolve(os.homedir()))) return undefined;
  const asked = options.limits.memo.agy;
  let state = readAgyState(homeDir);
  if (!((asked?.since ?? state.switch?.since ?? 0) > 0)) return undefined;
  const confirmed = asked !== undefined && asked.since > 0 && nowMs - asked.confirmedAt <= AGY_CONFIRMED_FOR_MS;
  const due = options.limits.refresh && confirmed && nowMs - (state.lastRunAt ?? 0) >= AGY_READ_EVERY_MS;
  if (due && !orca.has) {
    // Written before it runs: a crash mid-read still counts as the run, and no record means no run (review N2).
    if (!writeAgyState(homeDir, { ...state, lastRunAt: nowMs })) return undefined;
    const read = await readAgyUsage({ homeDir, nowMs, since: asked.since, env: options.env, platform: options.agyPlatform, run: options.runAgy, probe: options.agyProbe }, state.hold);
    state = { ...readAgyState(homeDir), lastRunAt: nowMs };
    const status = 'windows' in read ? 'ok' : read.status;
    // A status that stays is not news (review N6): its first time is kept, so the server is told once.
    state.status = status !== 'ok' && state.status?.status === status ? state.status : { status, at: nowMs };
    if ('windows' in read) {
      const key = options.accountKey ?? orca.account?.accountKey;
      state.reading = { windows: read.windows, readAt: read.readAt, ...(key ? { accountKey: key } : {}) };
      delete state.hold;
    } else if ((read.status === 'held' || read.status === 'signed_out') && read.evidence) {
      state.hold = { since: asked.since, evidence: read.evidence, status: read.status };
    }
    writeAgyState(homeDir, state);
  }
  const r = state.reading;
  if (!r || orca.has || nowMs - r.readAt >= AGY_SEND_FOR_MS) return undefined;
  const aliases = r.accountKey && r.accountKey === orca.account?.accountKey ? orca.account.accountAliases : undefined;
  return { windows: r.windows, readAt: r.readAt, ...(r.accountKey ? { accountKey: r.accountKey } : {}), ...(aliases ? { accountAliases: aliases } : {}) };
}
