import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { accountIdentity, accountKeyFor, addModelLimit, claudeModelLimits, openAiModelLimits, type BalanceInfo, type UsageWindow } from '@ai-usage-widget/core';
import { parseTimestampMs } from './fs-utils.js';
import { isOff, type OffList } from './off.js';

/**
 * Live subscription limits through this machine's own CLI logins (Claude Code, Codex), no Orca.
 *
 * Zero-credential rules:
 * - The access token is read into memory, sent only to the service that issued it, and dropped.
 *   It never reaches a file, a log, stdout, `--dry-run` output or our server.
 * - Tokens are never refreshed: that would rotate the CLI's own login. An expired login is a reason.
 * - Only numbers are picked out of the response (percent, reset time, plan tier); the email,
 *   user and account ids it also carries are never copied. The cache holds those numbers only.
 * - Every failure (no login, Keychain denied, 401/403/429, offline) becomes a reason string within
 *   5 seconds, and collection carries on with tokens only.
 */

export const LIVE_LIMITS_CACHE_TTL_MS = 60_000;
/** After a failed request the next waits 1, 2, 4... minutes, up to this, so a 429 is not hammered. */
export const LIVE_LIMITS_MAX_BACKOFF_MS = 30 * 60_000;
const HTTP_TIMEOUT_MS = 5_000;
const KEYCHAIN_TIMEOUT_MS = 2_000;
const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';

export interface LiveLimitOptions {
  homeDir: string;
  nowMs: number;
  env: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  /** The Keychain secret of a service, or null. Defaults to `security` on macOS, none elsewhere. */
  readKeychain?: (service: string) => Promise<string | null>;
}

export interface LiveLimits {
  windows: UsageWindow[];
  planLabel?: string;
  balance?: BalanceInfo;
  fetchedAt: number;
}

export interface NativeLogin {
  limits?: LiveLimits;
  /** Why there are no live limits (`limits` absent). */
  reason?: string;
  /** Card key of the signed-in account, a hash of the service's own id (never the id itself). */
  accountKey?: string;
  /** Keys earlier builds gave the same account (core legacyAccountKeys). */
  accountAliases?: string[];
}

const sha = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const clampPercent = (value: number) => Math.min(100, Math.max(0, Number(value.toFixed(2))));

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readText(file) ?? '');
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function macKeychain(service: string): Promise<string | null> {
  // `-w` prints only the secret. A denied or prompting item times out to null instead of blocking.
  return new Promise((resolve) => {
    execFile('security', ['find-generic-password', '-s', service, '-w'], { timeout: KEYCHAIN_TIMEOUT_MS }, (err, stdout) =>
      resolve(err ? null : stdout.trim() || null),
    );
  });
}

async function getJson(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
): Promise<{ body: unknown } | { reason: string }> {
  try {
    const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
    if (!res.ok) return { reason: `http_${res.status}` };
    return { body: await res.json() };
  } catch {
    return { reason: 'network' };
  }
}

function cacheFile(homeDir: string, service: string): string {
  return path.join(homeDir, '.ai-usage-widget', 'cache', `${service}-limits.json`);
}

function readCache(file: string, id: string, nowMs: number): LiveLimits | null {
  const raw = readJson(file);
  if (!raw || raw.v !== 1 || raw.id !== id || typeof raw.fetchedAt !== 'number' || !Array.isArray(raw.windows)) return null;
  if (nowMs - raw.fetchedAt < 0 || nowMs - raw.fetchedAt >= LIVE_LIMITS_CACHE_TTL_MS) return null;
  return {
    windows: raw.windows as UsageWindow[],
    fetchedAt: raw.fetchedAt,
    ...(typeof raw.planLabel === 'string' ? { planLabel: raw.planLabel } : {}),
    ...(raw.balance && typeof raw.balance === 'object' ? { balance: raw.balance as BalanceInfo } : {}),
  };
}

function writeCache(file: string, entry: Record<string, unknown>): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // Numbers only: windows, plan tier, balance, or a failure count. `id` is a hash of the config path and account.
    fs.writeFileSync(file, JSON.stringify(entry), { mode: 0o600 });
  } catch {
    // A read-only home only costs a request next time.
  }
}

async function cached(
  opts: LiveLimitOptions,
  service: string,
  id: string,
  fetchLimits: () => Promise<LiveLimits | { reason: string }>,
): Promise<LiveLimits | { reason: string }> {
  const file = cacheFile(opts.homeDir, service);
  const hit = readCache(file, id, opts.nowMs);
  if (hit) return hit;
  const last = readJson(file);
  const failed = last?.v === 1 && last.id === id && typeof last.retryAt === 'number' ? last : null;
  if (failed && opts.nowMs < Number(failed.retryAt)) return { reason: String(failed.reason ?? 'backoff') };
  const fresh = await fetchLimits();
  if ('windows' in fresh) writeCache(file, { v: 1, id, ...fresh });
  else {
    const failures = Number(failed?.failures ?? 0) + 1;
    const wait = Math.min(LIVE_LIMITS_MAX_BACKOFF_MS, LIVE_LIMITS_CACHE_TTL_MS * 2 ** (failures - 1));
    writeCache(file, { v: 1, id, reason: fresh.reason, failures, retryAt: Math.round(opts.nowMs + wait) });
  }
  return fresh;
}

// ---------------------------------------------------------------- Claude Code

/** `GET /api/oauth/usage` → windows. Same keys as the browser extension and Orca, so they merge. */
export function parseClaudeOauthUsage(raw: unknown): UsageWindow[] {
  const r = (raw ?? {}) as Record<string, unknown>;
  const windows: UsageWindow[] = [];
  const add = (bucket: unknown, key: string, label: string) => {
    const b = bucket as { utilization?: unknown; resets_at?: unknown } | null;
    if (typeof b?.utilization !== 'number' || !Number.isFinite(b.utilization)) return;
    if (windows.some((w) => w.key === key)) return;
    windows.push({ key, label, usedPercent: clampPercent(b.utilization), resetsAt: parseTimestampMs(b.resets_at) });
  };
  add(r.five_hour, 'session_5h', '5h');
  add(r.seven_day, 'weekly_7d', '7d');
  // Every per-model limit (`seven_day_opus`, `limits[]` Fable, any model added later), same keys as the phone.
  for (const win of claudeModelLimits(r)) addModelLimit(windows, win);
  return windows;
}

/**
 * Claude Team's two plans for a member, from the member's own rate limit tier (#258). The one
 * premium member seen (the admin's, 2026-12-04) has `default_claude_max_5x`, in the Keychain login's
 * `rateLimitTier` and as `userRateLimitTier` in ~/.claude.json: Premium is 6.25x Pro per session and
 * a Max-class tier fits it, Standard's 1.25x does not. `seatTier` (`team_tier_1` on that same member)
 * is an ordinal no page explains, so it is not used. No standard member's values have been seen:
 * anything else stays a bare `Team`, never a guessed `Team Standard`.
 */
export function claudeTeamPlan(rateLimitTier: unknown): 'Team Premium' | 'Team' {
  return typeof rateLimitTier === 'string' && /max_5x/i.test(rateLimitTier) ? 'Team Premium' : 'Team';
}

/** Claude Code's `subscriptionType` / `rateLimitTier` → a plan name. */
export function claudePlanLabel(subscriptionType: unknown, rateLimitTier: unknown): string | undefined {
  const sub = typeof subscriptionType === 'string' ? subscriptionType.toLowerCase() : '';
  const tier = typeof rateLimitTier === 'string' ? rateLimitTier.toLowerCase() : '';
  if (sub === 'team') return claudeTeamPlan(rateLimitTier);
  if (sub === 'enterprise') return 'Enterprise';
  if (sub === 'ultra') return 'Ultra';
  if (tier.includes('max_20x')) return 'Max 20x';
  if (sub === 'max' || tier.includes('max')) return 'Max';
  return ({ pro: 'Pro', free: 'Free' } as Record<string, string>)[sub];
}

/**
 * Where Claude Code keeps its login: `CLAUDE_CONFIG_DIR` (its own Keychain item, suffixed with the
 * first 8 hex of the folder's SHA-256, as Claude Code names it), then the default `~/.claude`.
 */
export function claudeConfigs(homeDir: string, env: LiveLimitOptions['env']) {
  const configs: Array<{ dir: string; state: string; keychainService: string }> = [];
  const custom = env.CLAUDE_CONFIG_DIR?.trim();
  if (custom) {
    configs.push({
      dir: custom,
      state: path.join(custom, '.claude.json'),
      keychainService: `Claude Code-credentials-${sha(custom).slice(0, 8)}`,
    });
  }
  configs.push({
    dir: path.join(homeDir, '.claude'),
    state: path.join(homeDir, '.claude.json'),
    keychainService: 'Claude Code-credentials',
  });
  return configs;
}

interface ClaudeOauth {
  accessToken: string;
  expiresAt?: unknown;
  subscriptionType?: unknown;
  rateLimitTier?: unknown;
}

function parseClaudeOauth(raw: string | null): ClaudeOauth | null {
  if (!raw) return null;
  try {
    const oauth = (JSON.parse(raw) as { claudeAiOauth?: ClaudeOauth }).claudeAiOauth;
    return typeof oauth?.accessToken === 'string' && oauth.accessToken.length > 0 ? oauth : null;
  } catch {
    return null;
  }
}

export async function readClaudeCodeLogin(opts: LiveLimitOptions): Promise<NativeLogin> {
  const readKeychain = opts.readKeychain ?? (process.platform === 'darwin' ? macKeychain : async () => null);
  let reason = 'not_signed_in';
  let accountKey: string | undefined;
  for (const config of claudeConfigs(opts.homeDir, opts.env)) {
    const org = (readJson(config.state)?.oauthAccount as { organizationUuid?: unknown } | undefined)?.organizationUuid;
    const key = typeof org === 'string' && org.length > 0 ? accountKeyFor('claude', org) : undefined;
    accountKey ??= key;
    for (const oauth of [
      parseClaudeOauth(await readKeychain(config.keychainService)),
      parseClaudeOauth(readText(path.join(config.dir, '.credentials.json'))),
    ]) {
      if (!oauth) continue;
      if (typeof oauth.expiresAt === 'number' && oauth.expiresAt <= opts.nowMs) {
        reason = 'login_expired';
        continue;
      }
      const planLabel = claudePlanLabel(oauth.subscriptionType, oauth.rateLimitTier);
      const result = await cached(opts, 'claude-code', sha(`${config.dir}|${org ?? ''}`).slice(0, 16), async () => {
        const res = await getJson(opts.fetchImpl ?? fetch, CLAUDE_USAGE_URL, {
          authorization: `Bearer ${oauth.accessToken}`,
          'anthropic-beta': 'oauth-2025-04-20',
          'user-agent': 'ai-usage-cli',
          accept: 'application/json',
        });
        if ('reason' in res) return res;
        const windows = parseClaudeOauthUsage(res.body);
        return windows.length > 0
          ? { windows, fetchedAt: Math.round(opts.nowMs), ...(planLabel ? { planLabel } : {}) }
          : { reason: 'no_windows_in_response' };
      });
      return { ...('windows' in result ? { limits: result } : { reason: result.reason }), ...(key ? { accountKey: key } : {}) };
    }
  }
  return { reason, ...(accountKey ? { accountKey } : {}) };
}

/**
 * The Team plan's kind of each of Claude Code's logins, by card key, from its state file
 * (`oauthAccount`, no secret) (#258). A file read only, no Keychain and no request, so it also runs
 * where Orca reads the limits. Only Claude Code's own logins (CLAUDE_CONFIG_DIR, ~/.claude), not the
 * folders of Orca's other accounts.
 */
export function readClaudeTeamPlans(homeDir: string, env: LiveLimitOptions['env']): Map<string, string> {
  const plans = new Map<string, string>();
  for (const config of claudeConfigs(homeDir, env)) {
    const account = readJson(config.state)?.oauthAccount as Record<string, unknown> | undefined;
    const org = account?.organizationUuid;
    if (typeof org !== 'string' || org.length === 0 || account!.organizationType !== 'claude_team') continue;
    const key = accountKeyFor('claude', org);
    if (!plans.has(key)) plans.set(key, claudeTeamPlan(account!.userRateLimitTier));
  }
  return plans;
}

/**
 * Where a person sets a variable for the programs they start: the shell's startup files. Orca reads
 * `CLAUDE_CONFIG_DIR` from the login shell's environment (its claude-profile-router), which this
 * background job does not share.
 */
const SHELL_STARTUP_FILES = ['.zshenv', '.zprofile', '.zshrc', '.zlogin', '.bash_profile', '.bash_login', '.bashrc', '.profile', '.config/fish/config.fish'];

/**
 * Which account this PC's own logins are, from their files only (no Keychain, no request): the
 * Claude organisation in Claude Code's state file, the ChatGPT account in Codex's `auth.json`. Orca
 * reads the same files for its "system-default" account but names Claude's only when it also has
 * accounts of its own (#303); this names it the same way when Orca does not.
 *
 * Only when the file is surely the one Orca read (review of #307): none of the variables that move
 * it (`CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_CUSTOM_OAUTH_URL`, `CODEX_HOME`) is set here or in the
 * shell's startup files. Set anywhere, Orca may read another folder than this job, and a reading
 * under the wrong account is worse than the default card. The files of a service that is off are not opened.
 */
export function readOwnLoginIds(homeDir: string, env: LiveLimitOptions['env'], off?: OffList): Partial<Record<'claude' | 'codex', { accountKey: string; accountAliases?: string[] }>> {
  // A startup file that is a link is not followed: it may lead into a protected folder (Documents,
  // iCloud) whose read asks the person on macOS, and one not read cannot rule a variable out.
  const linked = SHELL_STARTUP_FILES.some((f) => {
    try {
      return fs.lstatSync(path.join(homeDir, f)).isSymbolicLink();
    } catch {
      return false;
    }
  });
  const startup = linked ? '' : SHELL_STARTUP_FILES.map((f) => readText(path.join(homeDir, f)) ?? '').join('\n');
  const moved = (...names: string[]) => linked || names.some((n) => env[n]?.trim() || startup.includes(n));
  // Orca's and Claude Code's state file: the old `~/.claude/.config.json` while it exists, else `~/.claude.json`.
  const legacy = path.join(homeDir, '.claude', '.config.json');
  const org = isOff(off, 'claude') || moved('CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_CUSTOM_OAUTH_URL') ? undefined : (readJson(fs.existsSync(legacy) ? legacy : path.join(homeDir, '.claude.json'))?.oauthAccount as { organizationUuid?: unknown } | undefined)?.organizationUuid;
  const chatgpt = isOff(off, 'chatgpt') || moved('CODEX_HOME') ? undefined : (readJson(path.join(homeDir, '.codex', 'auth.json'))?.tokens as { account_id?: unknown } | undefined)?.account_id;
  return {
    ...(typeof org === 'string' && org.length > 0 ? { claude: accountIdentity('claude', org) } : {}),
    ...(typeof chatgpt === 'string' && chatgpt.length > 0 ? { codex: accountIdentity('chatgpt', chatgpt) } : {}),
  };
}

/** A bare `Team` card (Orca's, or an expired login's) gets the kind its login's state file says. */
export function withClaudeTeamPlans<T extends { providerGroup?: string; accountKey?: string; planLabel?: string }>(snapshots: T[], plans: Map<string, string>): T[] {
  return snapshots.map((s) => {
    const plan = s.providerGroup === 'claude' && s.accountKey && /^team$/i.test(s.planLabel ?? '') ? plans.get(s.accountKey) : undefined;
    return plan ? { ...s, planLabel: plan } : s;
  });
}

// ---------------------------------------------------------------- Codex

const CODEX_PLAN_LABELS: Record<string, string> = {
  free: 'Free',
  plus: 'Plus',
  pro: 'Pro',
  prolite: 'Pro',
  team: 'Team',
  enterprise: 'Enterprise',
  edu: 'Edu',
  go: 'Go',
};

interface WhamWindow {
  used_percent?: unknown;
  limit_window_seconds?: unknown;
  reset_at?: unknown;
  reset_after_seconds?: unknown;
}

function whamWindow(raw: unknown, key: string, label: string, nowMs: number): UsageWindow | null {
  const w = raw as WhamWindow | null;
  if (typeof w?.used_percent !== 'number' || !Number.isFinite(w.used_percent)) return null;
  const seconds = typeof w.limit_window_seconds === 'number' ? w.limit_window_seconds : null;
  if (seconds === 18_000) [key, label] = ['session_5h', '5h'];
  else if (seconds === 604_800) [key, label] = ['weekly_7d', '7d'];
  const resetsAt =
    parseTimestampMs(w.reset_at) ??
    (typeof w.reset_after_seconds === 'number' && Number.isFinite(w.reset_after_seconds)
      ? Math.round(nowMs + Math.max(0, w.reset_after_seconds) * 1000)
      : null);
  return { key, label, usedPercent: clampPercent(w.used_percent), resetsAt };
}

/** `GET chatgpt.com/backend-api/wham/usage` → windows, plan and credits. Ids and email are skipped. */
export function parseCodexWhamUsage(raw: unknown, nowMs: number): Omit<LiveLimits, 'fetchedAt'> {
  const r = (raw ?? {}) as {
    plan_type?: unknown;
    rate_limit?: { primary_window?: unknown; secondary_window?: unknown } | null;
    code_review_rate_limit?: { primary_window?: unknown } | null;
    credits?: { balance?: unknown } | null;
  };
  const windows = [
    whamWindow(r.rate_limit?.primary_window, 'session_5h', '5h', nowMs),
    whamWindow(r.rate_limit?.secondary_window, 'weekly_7d', '7d', nowMs),
    whamWindow(r.code_review_rate_limit?.primary_window, 'model_bucket:code_review', 'Code Review', nowMs),
  ].filter((w): w is UsageWindow => w !== null);
  // `additional_rate_limits[]`: per-model limits by the name the service gives them.
  for (const win of openAiModelLimits(raw, nowMs)) addModelLimit(windows, win);
  const planLabel = typeof r.plan_type === 'string' ? CODEX_PLAN_LABELS[r.plan_type.toLowerCase()] : undefined;
  const balance = typeof r.credits?.balance === 'string' ? Number.parseFloat(r.credits.balance) : r.credits?.balance;
  return {
    windows,
    ...(planLabel ? { planLabel } : {}),
    ...(typeof balance === 'number' && Number.isFinite(balance)
      ? { balance: { unit: 'credits' as const, remaining: Number(balance.toFixed(4)) } }
      : {}),
  };
}

export function codexHome(homeDir: string, env: LiveLimitOptions['env']): string {
  return env.CODEX_HOME?.trim() || path.join(homeDir, '.codex');
}

function jwtExpiryMs(token: string): number | null {
  try {
    const exp = (JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { exp?: unknown }).exp;
    return typeof exp === 'number' ? exp * 1000 : null;
  } catch {
    return null;
  }
}

export async function readCodexLogin(opts: LiveLimitOptions): Promise<NativeLogin> {
  const home = codexHome(opts.homeDir, opts.env);
  const tokens = readJson(path.join(home, 'auth.json'))?.tokens as { access_token?: unknown; account_id?: unknown } | undefined;
  const accountId = typeof tokens?.account_id === 'string' && tokens.account_id ? tokens.account_id : undefined;
  // The same key Orca and the phone give this ChatGPT account (core accountIdentity), so the PC's
  // tokens and limits land on one card whether or not Orca answered this sync.
  const keyed = accountId ? accountIdentity('chatgpt', accountId) : {};
  const accessToken = typeof tokens?.access_token === 'string' && tokens.access_token ? tokens.access_token : null;
  if (!accessToken) return { reason: 'not_signed_in_with_chatgpt', ...keyed };
  const expiry = jwtExpiryMs(accessToken);
  if (expiry !== null && expiry <= opts.nowMs) return { reason: 'login_expired', ...keyed };

  const result = await cached(opts, 'codex', sha(`${home}|${accountId ?? ''}`).slice(0, 16), async () => {
    const res = await getJson(opts.fetchImpl ?? fetch, CODEX_USAGE_URL, {
      authorization: `Bearer ${accessToken}`,
      ...(accountId ? { 'ChatGPT-Account-Id': accountId } : {}),
      'user-agent': 'ai-usage-cli',
      accept: 'application/json',
    });
    if ('reason' in res) return res;
    const parsed = parseCodexWhamUsage(res.body, opts.nowMs);
    return parsed.windows.length > 0 ? { ...parsed, fetchedAt: Math.round(opts.nowMs) } : { reason: 'no_windows_in_response' };
  });
  return { ...('windows' in result ? { limits: result } : { reason: result.reason }), ...keyed };
}
