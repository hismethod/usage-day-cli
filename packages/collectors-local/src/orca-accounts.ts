import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  accountIdentity,
  addModelLimit,
  CollectorResultSchema,
  deriveAccountKey,
  modelLimitWindow,
  type CollectorResult,
  type UsageWindow,
} from '@ai-usage-widget/core';

/**
 * Subscription limits from the Orca IDE's own `orca account list --json`, which already reads
 * every signed-in Claude, Codex and Antigravity account. Only numbers leave this module: no
 * email, organisation, account id, home folder or credential source is ever copied. Limits only,
 * never tokens, so the PC CLI's token counts are not counted twice.
 */

interface OrcaWindow {
  usedPercent?: unknown;
  windowMinutes?: unknown;
  resetsAt?: unknown;
  group?: unknown;
}

interface OrcaRateLimits {
  status?: unknown;
  planType?: unknown;
  updatedAt?: unknown;
  session?: OrcaWindow | null;
  weekly?: OrcaWindow | null;
  monthly?: OrcaWindow | null;
  /** Per-model windows: `fableWeekly`, and whatever `<model>Weekly` Orca adds next. */
  [field: string]: unknown;
  buckets?: unknown;
}

interface OrcaExtraAccount {
  accountId?: unknown;
  active?: unknown;
  rateLimits?: OrcaRateLimits | null;
}

const SERVICES = [
  { field: 'claude', extras: 'inactiveClaudeAccounts', providerId: 'claude', group: 'claude', name: 'Claude' },
  { field: 'codex', extras: 'inactiveCodexAccounts', providerId: 'codex', group: 'chatgpt', name: 'Codex' },
  // Orca reads only agy's current sign-in; its saved accounts carry the last reading they had as that
  // one, already sent then: sent again, the same account came twice (#319).
  { field: 'antigravity', extras: null, providerId: 'antigravity', group: 'antigravity', name: 'Antigravity' },
  { field: 'gemini', extras: null, providerId: 'gemini', group: 'gemini', name: 'Gemini' },
] as const;

const MAC_APP_BINARY = '/Applications/Orca.app/Contents/Resources/bin/orca';

function durationLabel(minutes: number): string {
  if (minutes === 43_200) return '30d';
  return minutes < 1440 ? `${Math.round(minutes / 60)}h` : `${Math.round(minutes / 1440)}d`;
}

function sameWindow(a: OrcaWindow, b: OrcaWindow): boolean {
  return a.usedPercent === b.usedPercent && a.windowMinutes === b.windowMinutes && a.resetsAt === b.resetsAt;
}

/** "Claude and GPT models" -> "Claude and GPT": the card already says which product it is. */
function groupName(group: unknown): string | null {
  if (typeof group !== 'string' || group.length === 0 || group.length > 40) return null;
  return group.replace(/\s*models?$/i, '').trim() || null;
}

function toWindow(raw: OrcaWindow, key: string, label: string): UsageWindow | null {
  if (typeof raw.usedPercent !== 'number' || !Number.isFinite(raw.usedPercent)) return null;
  const resetsAt =
    typeof raw.resetsAt === 'number' && Number.isFinite(raw.resetsAt) && raw.resetsAt > 0
      ? Math.round(raw.resetsAt)
      : null;
  return {
    key,
    label: label.slice(0, 64),
    usedPercent: Math.min(100, Math.max(0, Number(raw.usedPercent.toFixed(2)))),
    resetsAt,
  };
}

/** session/weekly/monthly first (the card shows the first of those it finds), then model buckets. */
export function orcaWindows(limits: OrcaRateLimits): UsageWindow[] {
  const buckets = (Array.isArray(limits.buckets) ? limits.buckets : []).filter(
    (b): b is OrcaWindow => typeof b === 'object' && b !== null,
  );
  const claimed = new Set<number>();
  const windows: UsageWindow[] = [];
  const named = (raw: OrcaWindow, duration: string): string => {
    // Antigravity's session is one of its buckets ("Gemini Models · Five Hour"): borrow its name.
    const index = buckets.findIndex((b, i) => !claimed.has(i) && sameWindow(b, raw));
    if (index === -1) return duration;
    claimed.add(index);
    const group = groupName(buckets[index]!.group);
    return group ? `${group} ${duration}` : duration;
  };

  for (const [field, key, duration] of [
    ['session', 'session_5h', '5h'],
    ['weekly', 'weekly_7d', '7d'],
    ['monthly', 'monthly_30d', '30d'],
  ] as const) {
    const raw = limits[field];
    if (!raw) continue;
    const win = toWindow(raw, key, named(raw, duration));
    if (win) windows.push(win);
  }
  // Orca's per-model fields (`fableWeekly` today, any `<model>Weekly` / `<model>Session` it adds later).
  for (const [field, raw] of Object.entries(limits)) {
    const m = /^([a-z][a-z0-9]{0,31})(Weekly|Session|Monthly)$/.exec(field);
    const win = m && raw && typeof raw === 'object' ? toWindow(raw as OrcaWindow, 'model', 'model') : null;
    if (!m || !win) continue;
    const period = m[2] === 'Weekly' ? '7d' : m[2] === 'Session' ? '5h' : '30d';
    addModelLimit(windows, modelLimitWindow(m[1]![0]!.toUpperCase() + m[1]!.slice(1), period, win.usedPercent, win.resetsAt));
  }
  buckets.forEach((bucket, i) => {
    const group = groupName(bucket.group);
    if (claimed.has(i) || !group || typeof bucket.windowMinutes !== 'number') return;
    const duration = durationLabel(bucket.windowMinutes);
    const slug = group.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    const win = slug ? toWindow(bucket, `model_bucket:${slug}_${duration}`, `${group} ${duration}`) : null;
    if (win) windows.push(win);
  });
  return windows.slice(0, 20);
}

// Orca's plan ids → the names Claude and ChatGPT show. `prolite` is a ChatGPT Pro tier, named Pro as on the phone.
const PLAN_NAMES: Record<string, string> = { max_20x: 'Max 20x', ultra: 'Ultra', max_5x: 'Max', prolite: 'Pro' };

function planLabel(planType: unknown): string | undefined {
  if (typeof planType !== 'string' || !/^[a-z0-9_]{1,24}$/.test(planType)) return undefined;
  if (PLAN_NAMES[planType]) return PLAN_NAMES[planType];
  return planType
    .split('_')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

function unavailable(providerId: string, reason: string): CollectorResult {
  return CollectorResultSchema.parse({ providerId, sourceType: 'orca_plugin', status: 'unavailable', reason });
}

/**
 * The service's own id for an account Orca knows: the Claude organisation, the ChatGPT account,
 * the Google subject. The same account gets the same id from every Orca (a personal and a work
 * machine) and from the browser, so it lands on one card; two different accounts never share one.
 * Orca's own account ids are per installation and cannot do that. Only a hash ever leaves.
 */
function nativeAccountId(
  result: Record<string, unknown>,
  field: (typeof SERVICES)[number]['field'],
  orcaId: string | undefined,
  ownLogins: OwnLogins,
): { accountKey: string; accountAliases?: string[] } | undefined {
  const section = result[field] as
    | {
        accounts?: Array<Record<string, unknown>>;
        systemDefaultOrganizationUuid?: unknown;
        systemDefault?: { providerAccountId?: unknown };
      }
    | undefined;
  const isSystem = orcaId === undefined || orcaId.includes('system-default');
  const listed = section?.accounts?.find((a) => a.id === orcaId);
  const pick = (value: unknown, service: 'claude' | 'chatgpt' | 'google') =>
    typeof value === 'string' && value.length > 0 ? accountIdentity(service, value) : undefined;
  // This PC's own login without Orca's id (Claude's when Orca has no accounts of its own, #303): the id
  // its own files give, which is what Orca reads there.
  if (field === 'claude') {
    return pick(isSystem ? section?.systemDefaultOrganizationUuid : listed?.organizationUuid, 'claude') ?? (isSystem ? ownLogins.claude : undefined);
  }
  if (field === 'codex') {
    return pick(isSystem ? section?.systemDefault?.providerAccountId : listed?.providerAccountId, 'chatgpt') ?? (isSystem ? ownLogins.codex : undefined);
  }
  if (field === 'antigravity') return pick(listed?.subject, 'google');
  return undefined;
}

/**
 * Turns `orca account list --json` into one result per account of each service, keyed by the
 * service's own account id (see `nativeAccountId`). When several accounts of one service are on
 * this machine they are labelled by plan ("Max 20x", "Team"), which reads the same on every
 * machine; the dashboard alias, once set, wins.
 */
export function parseOrcaAccountList(json: unknown, nowMs = Date.now(), ownLogins: OwnLogins = {}): CollectorResult[] {
  const root = json as {
    ok?: unknown;
    result?: Record<string, unknown> & { rateLimits?: Record<string, unknown> };
  } | null;
  const result = root?.ok === true ? root.result : undefined;
  const rateLimits = result?.rateLimits;
  if (!result || !rateLimits || typeof rateLimits !== 'object') {
    return [unavailable('orca', 'orca_cli_returned_no_rate_limits')];
  }

  const results: CollectorResult[] = [];
  for (const service of SERVICES) {
    // A managed account being active means the main entry is not the machine's own login.
    const activeManagedId = (result[service.field] as { activeAccountId?: unknown } | undefined)?.activeAccountId;
    const candidates: Array<{ limits: OrcaRateLimits; id?: string }> = [];
    const main = rateLimits[service.field] as OrcaRateLimits | undefined;
    if (main) candidates.push({ limits: main, ...(typeof activeManagedId === 'string' ? { id: activeManagedId } : {}) });
    const extras = service.extras && Array.isArray(rateLimits[service.extras]) ? (rateLimits[service.extras] as OrcaExtraAccount[]) : [];
    for (const extra of extras) {
      // The active Antigravity account is listed here too; it is already the main entry.
      if (extra && extra.active !== true && typeof extra.accountId === 'string' && extra.rateLimits) {
        candidates.push({ limits: extra.rateLimits, id: extra.accountId });
      }
    }

    const accounts = candidates
      .map((c) => ({ ...c, windows: c.limits.status === 'ok' ? orcaWindows(c.limits) : [] }))
      .filter((c) => c.windows.length > 0);
    if (accounts.length === 0) {
      results.push(unavailable(service.providerId, `orca_${service.field}_unavailable`));
      continue;
    }
    // Orca names the machine's own login `<service>-system-default` (authProvenance 'system').
    const systemIndex = accounts.findIndex((a) => a.id === undefined || a.id.includes('system-default'));
    const usedLabels = new Set<string>();

    accounts.forEach(({ limits, windows, id }, index) => {
      // Antigravity's reading is agy's current sign-in: the saved account Orca has active, else the one
      // Orca says agy is signed in to; neither known (Orca forgets it whenever agy rewrites its sign-in
      // on macOS, until it reads it again), none, and the server files it by its reset times (#319).
      const native = nativeAccountId(result, service.field, id, ownLogins) ?? (service.field === 'antigravity' ? orcaAgyAccount(json) : undefined);
      // Without the service's id (older Orca, Gemini), fall back to the previous rule: the
      // machine's own login and a lone account use the default card.
      const accountKey = native
        ? native.accountKey
        : accounts.length === 1 || index === systemIndex
          ? undefined
          : deriveAccountKey(`orca:${service.field}:${id ?? 'active'}`);
      const plan = planLabel(limits.planType);
      let accountLabel: string | undefined;
      if (accounts.length > 1) {
        const base = plan ?? `계정 ${index + 1}`;
        accountLabel = usedLabels.has(base) ? `${base} ${index + 1}` : base;
        usedLabels.add(accountLabel);
      }
      const updatedAt =
        typeof limits.updatedAt === 'number' && limits.updatedAt > 0 ? Math.round(limits.updatedAt) : Math.round(nowMs);
      results.push(
        CollectorResultSchema.parse({
          providerId: service.providerId,
          sourceType: 'orca_plugin',
          status: 'ok',
          snapshot: {
            providerId: service.providerId,
            providerGroup: service.group,
            ...(accountKey ? { accountKey } : {}),
            ...(native?.accountAliases ? { accountAliases: native.accountAliases } : {}),
            ...(accountLabel ? { accountLabel } : {}),
            displayName: service.name,
            sourceType: 'orca_plugin',
            ...(plan ? { planLabel: plan } : {}),
            windows,
            updatedAt,
          },
          diagnostics: { metricsAvailable: ['subscription_percent', 'resets_at'], metricsMissing: ['tokens'] },
        }),
      );
    });
  }
  return results;
}

/**
 * Where Orca's CLI may be, tried in order. Linux's is `orca-ide`: a bare `orca` there is the GNOME
 * screen reader. Windows has `orca.exe` and `orca.cmd` in `resources\bin`, on PATH or where the
 * installer puts the app (per user, else for everyone); only files that exist are listed, since
 * cmd.exe cannot say "not found".
 */
export function orcaCliCandidates(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  // The app's own CLI after PATH's: an `orca` link left behind by an older install can point nowhere.
  if (platform === 'darwin') return ['orca', MAC_APP_BINARY, ...(env.HOME ? [path.join(env.HOME, MAC_APP_BINARY)] : [])];
  if (platform !== 'win32') return ['orca-ide'];
  const onPath = (env.PATH ?? env.Path ?? '')
    .split(';')
    .filter(Boolean)
    .flatMap((dir) => ['orca.exe', 'orca.cmd'].map((name) => path.win32.join(dir, name)));
  const installed = [env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, 'Programs', 'Orca'), env.ProgramFiles && path.win32.join(env.ProgramFiles, 'Orca')]
    .filter((dir): dir is string => Boolean(dir))
    .flatMap((dir) => ['orca.exe', 'orca.cmd'].map((name) => path.win32.join(dir, 'resources', 'bin', name)));
  return [...onPath, ...installed].filter((file) => fs.existsSync(file));
}

function runOrca(binary: string, args: string[], timeoutMs: number): Promise<string> {
  // A .cmd only runs through cmd.exe; /s keeps the quoted path whole. The arguments are fixed words.
  const [file, argv, verbatim] = /\.cmd$/i.test(binary)
    ? ['cmd.exe', ['/d', '/s', '/c', `""${binary}" ${args.join(' ')}"`], true]
    : [binary, args, false];
  return new Promise((resolve, reject) => {
    execFile(
      file,
      argv,
      { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true, windowsVerbatimArguments: verbatim },
      // Orca's `--json` failures are JSON on stdout too ({ ok: false, error: { code } }): keep it for the reason.
      (err, stdout) => (err ? reject(Object.assign(err, { stdout })) : resolve(stdout)),
    );
  });
}

/**
 * Runs the first Orca CLI that works (see `orcaCliCandidates`): PATH lacks it under launchd, cron and
 * Task Scheduler, and PATH's may be broken. A timeout ends the search: the next one asks the same app.
 * Fails with the first real failure, else "not found".
 */
export async function runOrcaCli(args: string[], timeoutMs: number, candidates = orcaCliCandidates()): Promise<string> {
  let failure: unknown = Object.assign(new Error('Orca CLI not found'), { code: 'ENOENT' });
  for (const binary of candidates) {
    try {
      return await runOrca(binary, args, timeoutMs);
    } catch (err) {
      if ((err as { killed?: boolean }).killed) throw err;
      if ((failure as NodeJS.ErrnoException).code === 'ENOENT') failure = err;
    }
  }
  throw failure;
}

/**
 * Why `orca account list --json` failed, for the line the CLI prints: not installed, the app not
 * running, an Orca too old for the command, a CLI that cannot find its app, or no answer in time.
 */
export function orcaFailureReason(err: unknown): string {
  const e = err as NodeJS.ErrnoException & { killed?: boolean; stdout?: unknown };
  if (e.code === 'ENOENT') return 'orca_cli_not_available';
  if (e.killed) return 'orca_not_answering';
  let code: unknown;
  try {
    code = (JSON.parse(String(e.stdout ?? '')) as { error?: { code?: unknown } }).error?.code;
  } catch {
    // No JSON: the launcher failed before Orca's CLI ran ("Unable to determine Orca.app path").
    return 'orca_cli_broken';
  }
  if (code === 'runtime_unavailable') return 'orca_not_running';
  if (code === 'invalid_argument' || code === 'incompatible_runtime' || code === 'runtime_unsupported') return 'orca_outdated';
  return 'orca_not_answering';
}

/** Whether this machine can run the Orca CLI at all (fast: `orca --version`). */
export async function isOrcaCliAvailable(): Promise<boolean> {
  try {
    await runOrcaCli(['--version'], 5_000);
    return true;
  } catch {
    return false;
  }
}

/** This PC's own Claude Code and Codex logins, by their files (native-limits readOwnLoginIds). */
type OwnLogins = Partial<Record<'claude' | 'codex', { accountKey: string; accountAliases?: string[] }>>;

export interface CollectOrcaAccountsOptions {
  nowMs?: number;
  ownLogins?: OwnLogins;
  /** Returns the raw `orca account list --json` output; injected by tests. */
  runOrcaAccountList?: () => Promise<string>;
}

export async function collectOrcaAccounts(options: CollectOrcaAccountsOptions = {}): Promise<CollectorResult[]> {
  return (await readOrcaAccounts(options)).results;
}

/**
 * The Google account agy is signed in to on this machine, as Orca tells it (`result.antigravity
 * .currentAccount`, read from agy's own sign-in when `identityKnown`), even while Orca gives no
 * limits: agy's reading is that account's, keyed as Orca keys it. Orca not knowing, or no Orca: no
 * key, and nothing of agy's is sent (review S3: never another account's card).
 */
export function orcaAgyAccount(json: unknown): { accountKey: string; accountAliases?: string[] } | undefined {
  const current = (json as { result?: { antigravity?: { currentAccount?: { subject?: unknown; identityKnown?: unknown } } } } | null)?.result?.antigravity?.currentAccount;
  return current?.identityKnown === true && typeof current.subject === 'string' && current.subject.length > 0 ? accountIdentity('google', current.subject) : undefined;
}

/**
 * Whether Orca has Antigravity's limits in hand, read or failing (review S1): anything but absent
 * (1.4.280 to 1.4.287) or its "usage off" mark (`providerDisabledUsageSnapshot`: unavailable, never
 * updated, no error). While it does, agy is not asked as well.
 */
export function orcaHasAntigravity(json: unknown): boolean {
  const limits = (json as { result?: { rateLimits?: { antigravity?: { status?: unknown; updatedAt?: unknown; error?: unknown } | null } } } | null)?.result?.rateLimits?.antigravity;
  if (!limits || typeof limits !== 'object') return false;
  return !(limits.status === 'unavailable' && !limits.updatedAt && !limits.error);
}

/** `collectOrcaAccounts`, the account agy is signed in to (`orcaAgyAccount`) and whether Orca has Antigravity's limits in hand. */
export async function readOrcaAccounts(
  options: CollectOrcaAccountsOptions = {},
): Promise<{ results: CollectorResult[]; antigravity?: { accountKey: string; accountAliases?: string[] }; hasAntigravity?: boolean; antigravitySaved?: number }> {
  let raw: string;
  try {
    raw = await (options.runOrcaAccountList ?? (() => runOrcaCli(['account', 'list', '--json'], 30_000)))();
  } catch (err) {
    // Installed but not running (or not answering in time) is not the same as not installed.
    return { results: [unavailable('orca', orcaFailureReason(err))] };
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { results: [unavailable('orca', 'orca_cli_returned_invalid_json')] };
  }
  const antigravity = orcaAgyAccount(json);
  const saved = (json as { result?: { antigravity?: { accounts?: unknown } } } | null)?.result?.antigravity?.accounts;
  return {
    results: parseOrcaAccountList(json, options.nowMs, options.ownLogins),
    ...(antigravity ? { antigravity } : {}),
    hasAntigravity: orcaHasAntigravity(json),
    antigravitySaved: Array.isArray(saved) ? saved.length : 0,
  };
}
