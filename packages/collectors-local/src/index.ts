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
} from '@ai-usage-widget/core';
import { collectAntigravityLocal } from './antigravity.js';
import { collectClaudeCodeLocal, type LocalCollectorOptions } from './claude-code.js';
import { collectCodexLocal } from './codex.js';
import { collectGeminiLocal } from './gemini-local.js';
import { collectOrcaAccounts } from './orca-accounts.js';
import { clineTaskDirs, collectClineLocal, collectOpenCodeLocal } from './other-tools.js';
import {
  claudeConfigs,
  codexHome,
  readClaudeCodeLogin,
  readClaudeTeamPlans,
  readCodexLogin,
  withClaudeTeamPlans,
} from './native-limits.js';
import { readCodexResetCredits } from './codex-reset-credits.js';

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
}

export interface LocalCollectionBundle {
  collectedAt: number;
  payload: IngestPayload;
  results: CollectorResult[];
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
  const plans = readClaudeTeamPlans(homeDir, env);
  if (memo) memo.claudeTeamPlans = plans;
  return plans;
}

export async function collectAllLocal(
  options: CollectAllLocalOptions = {},
): Promise<LocalCollectionBundle> {
  const homeDir = options.homeDir ?? os.homedir();
  const realHome = path.resolve(homeDir) === path.resolve(os.homedir());
  const nowMs = options.nowMs ?? Date.now();
  const providers = options.providers ?? [...LOCAL_COLLECTOR_PROVIDERS];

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
export { forgetLogsNotReadSince, logsChangedSince, readLogsIncrementally } from './fs-utils.js';

/**
 * Folders an AI tool writes its usage logs into, existing or not: the live sync watches them to
 * send new tokens soon after they are written. Every round still reads every collector, so a
 * folder created later is picked up by the next limit refresh.
 */
export function localLogDirs(homeDir: string, env: Record<string, string | undefined> = process.env): string[] {
  const codex = codexHome(homeDir, env);
  return [
    ...claudeConfigs(homeDir, env).map((config) => path.join(config.dir, 'projects')),
    path.join(codex, 'sessions'),
    path.join(codex, 'archived_sessions'),
    path.join(homeDir, '.gemini'), // Antigravity's brain folders and Gemini CLI's chats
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
  parseOrcaAccountList,
  type CollectOrcaAccountsOptions,
} from './orca-accounts.js';

export interface CollectMachineOptions extends CollectAllLocalOptions {
  /** Add the limits of every account Orca knows (default true). */
  includeOrca?: boolean;
  /** Stands in for `orca account list --json` (tests). */
  runOrcaAccountList?: () => Promise<string>;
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
  if (options.includeOrca === false) return collectAllLocal(options);

  const memo = options.limits?.memo;
  const orcaRead =
    (!options.limits?.refresh && memo?.orca) ||
    (await collectOrcaAccounts({ nowMs: options.nowMs, runOrcaAccountList: options.runOrcaAccountList }));
  if (memo) memo.orca = orcaRead;
  // Orca says only `Team`: Claude Code's own state file says which Team plan (#258).
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? (path.resolve(homeDir) === path.resolve(os.homedir()) ? process.env : {});
  const plans = teamPlans(options, homeDir, env);
  const orcaResults = orcaRead.map((r) => (r.snapshot ? { ...r, snapshot: withClaudeTeamPlans([r.snapshot], plans)[0]! } : r));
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
    if (accounts.length > 1) return { ...local, accountKey: ALL_ACCOUNTS_KEY, accountLabel: 'All accounts' };
    return accounts[0]!.accountKey ? { ...local, accountKey: accounts[0]!.accountKey } : local;
  };
  const results = [
    ...bundle.results.map((r) => (r.snapshot ? { ...r, snapshot: attribute(r.snapshot) } : r)),
    ...orcaResults,
  ];
  return {
    collectedAt: bundle.collectedAt,
    results,
    payload: IngestPayloadSchema.parse({
      ...bundle.payload,
      snapshots: [...bundle.payload.snapshots.map(attribute), ...orcaSnapshots],
    }),
  };
}
