import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ACCOUNT_LABEL_MAX_LENGTH,
  ALL_ACCOUNTS_KEY,
  BRAND_CONFIG,
  PROVIDER_GROUP_LABELS,
  ProviderIdSchema,
  assertNoSensitiveData,
  deriveAccountKey,
  formatLimitReads,
  isSensitiveDataFree,
  resolveProviderGroup,
} from '@ai-usage-widget/core';
import { deviceName, forgetThisComputer, refreshBackgroundJob, runConnect, runDisconnect, type CommandRunner } from './connect.js';
import { runLive } from './live.js';
import { historyKey, runHistory, startHistory } from './history.js';
import { RESET_REQUESTS_EVERY_MS, noteResetSwitch, serveResetRequests } from './reset-requests.js';
import { askAgySwitch } from './agy-switch.js';
import { askOff, readOff } from './off.js';
import { networkReason, networkText, type NetworkReason } from './network.js';
import { CLI_VERSION, UPDATE_CHECK_MS, confirmUpdate, installedCli, readUpdateState, updateCli } from './update.js';
import { keepTokenKeys, limitsUnchanged, planPush, readSyncState, recordPush, syncStatePath, syncTarget, writeSyncState } from './sync-state.js';
import { detectLang, paint, type Lang } from './ui.js';
import { withHomeLock } from './home-lock.js';
import { configureStatusLine } from './statusline.js';
import { terminalLimits, terminalStatus, terminalSummary } from './terminal.js';
import { stableDeviceId } from './device-id.js';
import {
  LOCAL_COLLECTOR_PROVIDERS,
  collectMachine,
  isOff,
  localLogDirs,
  logsChangedSince,
  withoutOff,
  type LimitsMemo,
  type LocalCollectorProviderId,
} from '@ai-usage-widget/collectors-local';

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  fetchImpl?: typeof fetch;
  /** Ends `--watch` (Ctrl-C does the same from a terminal). */
  signal?: AbortSignal;
  /** Stands in for `orca account list --json` (tests). */
  runOrcaAccountList?: () => Promise<string>;
  /** Stands in for `launchctl` (tests). */
  launchctl?: (args: string[]) => Promise<void>;
  /** Stands in for `systemctl` and `crontab` (tests). */
  run?: CommandRunner;
  /** Stands in for `process.platform` (tests). */
  platform?: NodeJS.Platform;
  /** Stands in for starting a program that outlives this one (tests). */
  spawnDetached?: (cmd: string, args: string[]) => void;
  /** Language of what a person reads (default English; a terminal follows its locale). */
  lang?: Lang;
  /** ANSI accents, for a terminal only. */
  color?: boolean;
  columns?: number;
}

export interface ParsedCollectArgs {
  command: 'collect' | 'help';
  dryRun: boolean;
  json: boolean;
  push: boolean;
  /** Server base URL (`--server`, or its older name `--endpoint`). */
  endpoint?: string;
  token?: string;
  deviceId?: string;
  homeDir?: string;
  timezone?: string;
  tzOffsetMinutes?: number;
  providers?: LocalCollectorProviderId[];
  accountKey?: string;
  accountLabel?: string;
  /** Seconds between syncs; set by `--watch`. */
  watchSeconds?: number;
  /** Stay up and send soon after the logs change (`--live`, what the background job runs). */
  live?: boolean;
  saveConfig?: boolean;
  /** Skip the Orca app's subscription limits (`--no-orca`). */
  noOrca?: boolean;
  /** Send every hourly bucket, not only the ones that changed (`--full`). */
  full?: boolean;
  /** Send this PC's days before its sync window once (`--history`, which the live sync starts when the server asks). */
  history?: boolean;
}

/** What `--save-config` keeps in `~/.ai-usage-widget/cli-config.json` (mode 0600). */
export interface CliConfigFile {
  server?: string;
  token?: string;
  accountLabel?: string;
  accountKey?: string;
  deviceId?: string;
}

export const DEFAULT_SERVER_URL = 'http://127.0.0.1:8787';
const DEFAULT_WATCH_SECONDS = 60;
const PUSH_TIMEOUT_MS = 30_000;
/** The live sync's first limits always go out (a new CLI confirms itself on a push). */
let pushedThisRun = false;
const MIN_WATCH_SECONDS = 10;

export function cliConfigPath(homeDir = os.homedir()): string {
  return path.join(homeDir, '.ai-usage-widget', 'cli-config.json');
}

export function readCliConfig(file: string): CliConfigFile {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    const pick = (key: keyof CliConfigFile) =>
      typeof raw[key] === 'string' && raw[key] ? { [key]: raw[key] as string } : {};
    return {
      ...pick('server'),
      ...pick('token'),
      ...pick('accountLabel'),
      ...pick('accountKey'),
      ...pick('deviceId'),
    };
  } catch {
    return {};
  }
}

function linkTarget(config: CliConfigFile): string | null {
  return config.server && config.token ? syncTarget(config.server, config.token) : null;
}

function writeCliConfig(file: string, config: CliConfigFile): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  // `mode` only applies when the file is created; tighten an existing one too.
  fs.chmodSync(file, 0o600);
}

function validateAccountLabel(label: string): string {
  const trimmed = label.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > ACCOUNT_LABEL_MAX_LENGTH ||
    trimmed.includes('@') ||
    !isSensitiveDataFree(trimmed)
  ) {
    throw new Error(
      `--account-label must be a short alias (1-${ACCOUNT_LABEL_MAX_LENGTH} chars) such as 개인 or 회사, never an email`,
    );
  }
  return trimmed;
}

export function parseCliArgs(argv: string[]): ParsedCollectArgs {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    return { command: 'help', dryRun: true, json: false, push: false };
  }
  if (command !== 'collect') {
    throw new Error(`Unknown command: ${command}. Expected "collect".`);
  }

  const out: ParsedCollectArgs = { command: 'collect', dryRun: false, json: false, push: false };

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    const next = rest[i + 1];
    if (arg === '--dry-run') {
      out.dryRun = true;
    } else if (arg === '--json') {
      out.json = true;
    } else if (arg === '--push') {
      out.push = true;
    } else if (arg === '--save-config') {
      out.saveConfig = true;
    } else if (arg === '--no-orca') {
      out.noOrca = true;
    } else if (arg === '--full') {
      out.full = true;
    } else if (arg === '--live') {
      out.live = true;
    } else if (arg === '--history') {
      out.history = true;
    } else if ((arg === '--server' || arg === '--endpoint') && next) {
      out.endpoint = rest[++i];
    } else if (arg === '--token' && next) {
      out.token = rest[++i];
    } else if (arg === '--device-id' && next) {
      out.deviceId = rest[++i];
    } else if (arg === '--home' && next) {
      out.homeDir = rest[++i];
    } else if (arg === '--timezone' && next) {
      out.timezone = rest[++i];
    } else if (arg === '--account-label' && next) {
      out.accountLabel = validateAccountLabel(rest[++i]!);
    } else if (arg === '--account-key' && next) {
      const key = ProviderIdSchema.safeParse(rest[++i]);
      if (!key.success) {
        throw new Error('--account-key must be a lowercase slug such as personal or work');
      }
      out.accountKey = key.data;
    } else if (arg === '--watch') {
      // The interval is optional: `--watch` alone means every 60 seconds.
      if (next !== undefined && /^\d+$/.test(next)) {
        out.watchSeconds = Number.parseInt(rest[++i]!, 10);
      } else {
        out.watchSeconds = DEFAULT_WATCH_SECONDS;
      }
      if (out.watchSeconds < MIN_WATCH_SECONDS) {
        throw new Error(`--watch interval must be at least ${MIN_WATCH_SECONDS} seconds`);
      }
    } else if (arg === '--tz-offset' && next) {
      const parsedOffset = Number.parseInt(rest[++i]!, 10);
      if (!Number.isFinite(parsedOffset) || parsedOffset < -720 || parsedOffset > 840) {
        throw new Error('Invalid --tz-offset value (expected integer minutes between -720 and 840)');
      }
      out.tzOffsetMinutes = parsedOffset;
    } else if (arg === '--providers' && next) {
      const requested = rest[++i]!
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const validSet = new Set<string>(LOCAL_COLLECTOR_PROVIDERS);
      for (const item of requested) {
        if (!validSet.has(item)) {
          throw new Error(
            `Unknown local provider "${item}". Supported: ${LOCAL_COLLECTOR_PROVIDERS.join(', ')}`,
          );
        }
      }
      out.providers = requested as LocalCollectorProviderId[];
    } else if (arg === '--help' || arg === '-h') {
      return { command: 'help', dryRun: true, json: false, push: false };
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }

  if (out.live && (!out.push || out.dryRun)) {
    throw new Error('--live sends as it goes: use it with --push');
  }
  if (out.history && (!out.push || out.dryRun || out.live || out.watchSeconds)) {
    throw new Error('--history sends once: use it with --push, without --live or --watch');
  }
  if (!out.push) {
    out.dryRun = true;
  }
  return out;
}

function buildIngestUrl(endpoint: string): string {
  const trimmed = endpoint.replace(/\/+$/, '');
  return trimmed.endsWith('/v1/ingest') ? trimmed : `${trimmed}/v1/ingest`;
}

/** Why a push was refused, in words a person can act on. The token itself is never printed. */
function describePushFailure(status: number, errorCode: string | undefined): string {
  const hint =
    status === 401
      ? 'ingest token missing or wrong: pass --token or re-run with --save-config'
      : status === 403
        ? 'this ingest token is scoped to another channel: issue a "cli" or "all" token'
        : status === 422
          ? 'the server rejected the payload (schema or privacy check)'
          : status === 404
            ? 'no ingest API at this address: check --server'
            : 'server error';
  return `Ingest push failed with HTTP ${status}${errorCode ? ` (${errorCode})` : ''}: ${hint}`;
}

function formatHelp(): string {
  return [
    `Usage: curl -fsSL ${BRAND_CONFIG.publicOrigin}/c/<CODE> | sh   Connect this PC (the command your dashboard shows)`,
    '       ai-usage connect --server <your site> [--code <CODE>]',
    '                                              Link this PC (approve once in the browser, or with a code)',
    '       ai-usage disconnect                     Unlink this PC and stop background sync',
    '       ai-usage statusline                     Show cached usage and local reset times (offline)',
    '       ai-usage statusline on|off              Enable or remove the Usage.day line in Claude Code',
    '       ai-usage collect [options]',
    '',
    'Options:',
    '  --dry-run                Collect and validate locally without pushing (default)',
    '  --json                   Output normalized JSON payload and collector results',
    `  --providers <list>       Comma-separated: ${LOCAL_COLLECTOR_PROVIDERS.join(',')}`,
    '  --home <dir>             Override home directory (useful for fixture testing)',
    '  --device-id <id>         Override opaque device identifier',
    '  --timezone <iana>        IANA timezone for local "today" midnight (default: system TZ)',
    '  --tz-offset <minutes>    UTC offset minutes east of UTC (e.g. 540 for KST)',
    '  --push                   Push validated numeric snapshots to the server',
    '  --full                   Send all 30 days of hourly buckets (default: only hours that changed)',
    `  --server <url>           Server base URL (default ${DEFAULT_SERVER_URL}; alias --endpoint)`,
    '  --token <ingest_token>   Write-only ingest Bearer token (or AI_USAGE_INGEST_TOKEN env)',
    '  --account-label <alias>  Which account these logs belong to, e.g. 개인 or 회사',
    '  --account-key <slug>     Explicit account key (default: derived from the alias)',
    '  --watch [seconds]        Keep syncing every N seconds (default 60) until Ctrl-C',
    '  --live                   Keep running: new tokens about 30s after a tool writes them, limits',
    '                           every 90s while you work and every 10 min otherwise (with --push)',
    '  --history                Send the days before the last 31, up to 13 months, once (with --push;',
    '                           the background sync starts it when the server asks)',
    '  --no-orca                Skip Orca, the optional multi-account source (orca account list)',
    '  --save-config            Remember --server, --token and the account in',
    '                           ~/.ai-usage-widget/cli-config.json (mode 0600)',
  ].join('\n');
}

interface ResolvedSettings {
  savedTarget: string | null;
  server: string;
  token?: string;
  accountKey?: string;
  accountLabel?: string;
  deviceId?: string;
  /** Set by hand (flag or cli-config.json), the only id --save-config writes. */
  pinnedDeviceId?: string;
}

const TOOL_NAMES: Record<string, string> = {
  claude_code: 'Claude Code',
  codex: 'Codex CLI',
  gemini: 'Gemini CLI',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
  cline: 'Cline',
};

function compactTokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(n);
}

const COLLECT_TEXT = {
  en: {
    found: (device: string, account?: string) => `Found on this computer (device ${device}${account ? `, account ${account}` : ''}):`,
    nothing: 'nothing yet: no AI tool logs or logins on this computer',
    used: (limits: string) => `${limits} used`,
    today: (n: string) => `today ${n} tokens`,
    limitsMissing: (why: string) => `limits: ${why}`,
    orca: (n: number) => `Orca: ${n} account${n === 1 ? '' : 's'} (optional, auto-detected)`,
    noOrca: 'Orca: not installed (optional)',
    orcaDown: {
      orca_not_answering: "Orca: didn't answer in time (will retry on the next sync)",
      orca_not_running: "Orca: the app isn't running (open it to add limits for its other accounts)",
      orca_outdated: "Orca: this version doesn't report account limits (update Orca to add them)",
      orca_cli_broken: "Orca: the orca command can't find the Orca app (reinstall or update Orca)",
    } as Record<string, string>,
    missing: (names: string) => `Not found: ${names}`,
    sent: (items: string) => `First sync sent: ${items}`,
    sentNothing: 'First sync sent. No AI tool usage found on this computer yet. It will show up after you use one.',
    accounts: (service: string, n: number) => `${service} ${n} account${n === 1 ? '' : 's'}`,
    todayTotal: (n: string) => `today ${n} tokens`,
    accepted: (snapshots: number, buckets: number) =>
      `Server accepted ${snapshots} snapshot${snapshots === 1 ? '' : 's'} and ${buckets} hourly bucket${buckets === 1 ? '' : 's'} from the last 30 days`,
  },
  ko: {
    found: (device: string, account?: string) => `이 컴퓨터에서 찾은 것 (기기 ${device}${account ? `, 계정 ${account}` : ''}):`,
    nothing: '아직 없어요. 이 컴퓨터에서 AI 도구 로그나 로그인을 찾지 못했어요',
    used: (limits: string) => `${limits} 사용`,
    today: (n: string) => `오늘 ${n} 토큰`,
    limitsMissing: (why: string) => `한도를 확인하지 못했어요: ${why}`,
    orca: (n: number) => `Orca: 계정 ${n}개의 한도를 불러왔어요`,
    noOrca: 'Orca: 없어요 (없어도 괜찮아요)',
    orcaDown: {
      orca_not_answering: 'Orca: 시간 안에 답이 없었어요. 다음 동기화 때 다시 물어볼게요',
      orca_not_running: 'Orca: 앱이 꺼져 있어요. Orca 앱을 켜면 다른 계정 한도도 함께 보내요',
      orca_outdated: 'Orca: 이 버전은 계정 한도를 알려 주지 않아요. Orca를 업데이트하면 다른 계정 한도도 함께 보내요',
      orca_cli_broken: 'Orca: orca 명령이 Orca 앱을 찾지 못해요. Orca를 다시 설치하거나 업데이트해 주세요',
    } as Record<string, string>,
    missing: (names: string) => `찾지 못했어요: ${names}`,
    sent: (items: string) => `첫 데이터를 보냈어요. 보낸 항목: ${items}`,
    sentNothing: '첫 데이터를 보냈어요. 아직 이 컴퓨터에서 찾은 AI 도구 사용량이 없어요. AI 도구를 쓰면 다음에 보낼 때 보여요.',
    accounts: (service: string, n: number) => `${service} ${n}개`,
    todayTotal: (n: string) => `오늘 토큰 ${n}`,
    accepted: (snapshots: number, buckets: number) => `서버가 받았어요: 항목 ${snapshots}개, 최근 30일 시간별 기록 ${buckets}개`,
  },
};

/**
 * How this round's read of each service's limits went, for the server (`x-limit-reads`, item 202): the
 * collector's own word when the read failed (`login_expired`, `http_429`), `ok` when the payload
 * carries that service's limits (the PC's own read or Orca's), nothing when it cannot tell.
 */
export function limitReadsOf(bundle: Pick<Awaited<ReturnType<typeof collectMachine>>, 'results' | 'payload'>): string {
  const words: Record<string, string> = {};
  for (const [providerId, group] of [['claude_code', 'claude'], ['codex', 'chatgpt']] as const) {
    const failed = bundle.results.find((r) => r.providerId === providerId && r.reason?.startsWith('limits_'))?.reason;
    if (failed) words[group] = failed.slice('limits_'.length);
    else if (bundle.payload.snapshots.some((s) => resolveProviderGroup(s.providerId, s.providerGroup) === group && s.windows.length > 0)) words[group] = 'ok';
  }
  return formatLimitReads(words);
}

/** What was found on this PC, one line per card source: limits used and today's tokens. Numbers only. */
export function describeCollection(
  bundle: Awaited<ReturnType<typeof collectMachine>>,
  accountLabel?: string,
  lang: Lang = 'en',
  p = paint(),
): string[] {
  const t = COLLECT_TEXT[lang];
  const found: string[] = [];
  const missing: string[] = [];
  let orcaAccounts = 0;
  let orcaInstalled = false;
  let orcaDown: string | undefined;
  for (const res of bundle.results) {
    const snap = res.snapshot;
    if (res.sourceType === 'orca_plugin') {
      if (res.reason && t.orcaDown[res.reason]) orcaDown = t.orcaDown[res.reason];
      else if (res.reason !== 'orca_cli_not_available') orcaInstalled = true;
      if (snap) orcaAccounts += 1;
    }
    if (!snap) {
      if (res.sourceType === 'cli') missing.push(TOOL_NAMES[res.providerId] ?? res.providerId);
      continue;
    }
    const group = snap.providerGroup ?? snap.providerId;
    const name =
      res.sourceType === 'orca_plugin'
        ? `Orca · ${snap.displayName}`
        : `${snap.displayName}${snap.providerId.endsWith(`_${group}`) ? ` · ${PROVIDER_GROUP_LABELS[group] ?? group}` : ''}`;
    const account = snap.accountLabel ? ` (${snap.accountLabel})` : '';
    const today = snap.tokens?.find((tk) => tk.period === 'today')?.totalTokens;
    const limits = snap.windows.slice(0, 2).map((w) => `${w.label} ${Math.round(w.usedPercent)}%`).join(' · ');
    const detail = [
      limits ? t.used(limits) : null,
      today !== undefined ? t.today(compactTokens(today)) : null,
      res.reason?.startsWith('limits_') ? t.limitsMissing(res.reason.slice('limits_'.length).replace(/_/g, ' ')) : null,
    ].filter(Boolean);
    found.push(`  ${p.ok('✓')} ${`${name}${account}`.padEnd(28)} ${p.dim(detail.join(' · '))}`);
  }
  return [
    t.found(bundle.payload.deviceId, accountLabel),
    ...(found.length > 0 ? found : [`  ${t.nothing}`]),
    orcaInstalled ? t.orca(orcaAccounts) : (orcaDown ?? t.noOrca),
    ...(missing.length > 0 ? [t.missing(missing.join(', '))] : []),
  ];
}

/** "첫 데이터를 보냈어요. 보낸 항목: Claude 2개, ChatGPT 1개 · 오늘 토큰 14.2M": accounts per service and today's tokens. */
export function summarizeSent(payload: Awaited<ReturnType<typeof collectMachine>>['payload'], lang: Lang = 'en'): string {
  const t = COLLECT_TEXT[lang];
  const accounts = new Map<string, Set<string>>();
  let today = 0;
  for (const s of payload.snapshots) {
    const group = s.providerGroup ?? s.providerId;
    const keys = accounts.get(group) ?? new Set<string>();
    accounts.set(group, keys);
    // "All accounts" is this PC's token card for several accounts, not one more account.
    if (s.accountKey !== ALL_ACCOUNTS_KEY) keys.add(s.accountKey ?? '');
    today += s.tokens?.find((tk) => tk.period === 'today')?.totalTokens ?? 0;
  }
  if (accounts.size === 0) return t.sentNothing;
  const services = [...accounts].map(([group, keys]) => t.accounts(PROVIDER_GROUP_LABELS[group] ?? group, Math.max(1, keys.size)));
  return t.sent(`${services.join(', ')}${today > 0 ? ` · ${t.todayTotal(compactTokens(today))}` : ''}`);
}

/** The first sync, as `connect` prints it: what was found, what the server took, or why it failed. */
export type FirstSync = { lines: string[]; summary: string; accepted: string } | { error: string };

interface PushResult {
  status: number;
  accepted?: number;
  bucketsSent: number;
  full: boolean;
  /** A removed service is back: the next round reads it and sends everything. */
  again: boolean;
  /** The CLI version the site offers (`x-ai-usage-cli`), when it says. */
  latestCli?: number;
}

/** Why a round sent nothing: the network's reason, or `server` when the site answered with an error. */
export type SyncFailure = NetworkReason | 'server';
type Round = { bundle: Awaited<ReturnType<typeof collectMachine>>; pushResult?: PushResult } | { error: string; reason?: SyncFailure } | 'uninstalled';

/** Collects and (with `--push`) sends once. `'uninstalled'`: the dashboard removed this PC, and it has just cleaned itself up. */
async function collectAndPush(
  parsed: ParsedCollectArgs,
  settings: ResolvedSettings,
  io: CliIo,
  live?: { refresh: boolean; memo: LimitsMemo },
  onCollected?: (meters: string[]) => void,
): Promise<Round> {
  const homeDir = parsed.homeDir ?? os.homedir();
  const base = buildIngestUrl(settings.server).replace(/\/v1\/ingest$/, '');
  const stateFile = syncStatePath(homeDir);
  const state = readSyncState(stateFile);
  const target = syncTarget(settings.server, settings.token);
  // What its owner removed is left alone: as this server last said it, else asked before anything is read.
  const off = !parsed.push || parsed.dryRun ? undefined : ((state?.target === target ? state.off : undefined) ?? (await askOff({ base, token: settings.token, fetchImpl: io.fetchImpl, memo: live?.memo })));
  // Antigravity's limits from agy (#257): the server's latest word on its switch, before a read is due.
  if (live?.refresh && parsed.push && !parsed.dryRun && !isOff(off, 'antigravity')) {
    await askAgySwitch({
      base,
      token: settings.token,
      homeDir,
      memo: live.memo,
      env: homeDir === os.homedir() ? process.env : {},
      nowMs: Date.now(),
      fetchImpl: io.fetchImpl,
    });
  }
  let bundle = await collectMachine({
    limits: live,
    homeDir: parsed.homeDir,
    providers: parsed.providers,
    off,
    deviceId: settings.deviceId,
    timezone: parsed.timezone,
    tzOffsetMinutes: parsed.tzOffsetMinutes,
    accountKey: settings.accountKey,
    accountLabel: settings.accountLabel,
    includeOrca: !parsed.noOrca,
    runOrcaAccountList: io.runOrcaAccountList,
  });

  // Subscription limits of every account signed in to Orca, when Orca is installed. They carry
  // their own account keys and no tokens, so the alias above and the token counts stay untouched.
  // Final defense-in-depth zero-credential check before printing or pushing
  assertNoSensitiveData(bundle);
  onCollected?.(terminalSummary(terminalLimits(bundle.payload), io));

  let pushResult: PushResult | undefined;
  if (parsed.push && !parsed.dryRun) {
    const fetchFn = io.fetchImpl ?? fetch;
    const url = buildIngestUrl(settings.server);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (settings.token) {
      headers.authorization = `Bearer ${settings.token}`;
      // The server keeps the computer's name current for its owner's connect screen.
      const name = deviceName();
      if (name) headers['x-device-name'] = encodeURIComponent(name);
      // Which CLI and who ran it (item 172): the Windows app sets AI_USAGE_RUN_BY=app for its own sync.
      headers['x-cli-version'] = String(CLI_VERSION);
      headers['x-run-by'] = process.env.AI_USAGE_RUN_BY === 'app' ? 'app' : live ? 'job' : 'once';
      // Why a limit read failed, in a word (item 202): a server from before it reads no such header.
      const reads = limitReadsOf(bundle);
      if (reads) headers['x-limit-reads'] = reads;
    }
    // A name the person gave wins anyway; otherwise a sync Orca missed keeps the keys Orca gave.
    const orca =
      parsed.noOrca || settings.accountKey
        ? 'off'
        : bundle.results.some((r) => r.providerId === 'orca' && r.status === 'unavailable')
          ? 'down'
          : 'answered';
    const kept = keepTokenKeys(bundle.payload, state, orca, bundle.antigravityKey);
    bundle = { ...bundle, payload: { ...kept.payload, snapshots: withoutOff(kept.payload.snapshots, off) } };
    const plan = planPush(bundle.payload, state, { target, nowMs: bundle.collectedAt, forceFull: parsed.full });
    // A live round with no new hours sends nothing between limit refreshes (a tool wrote a prompt, not
    // usage), nor when the limits read as at the last push: once a run and every ALIVE_EVERY_MS it goes anyway.
    if (live && !plan.full && plan.bucketsSent === 0) {
      if (!live.refresh) return { bundle };
      if (pushedThisRun && limitsUnchanged(state, bundle.payload, bundle.collectedAt)) return { bundle };
    }

    let response: Response;
    try {
      response = await fetchFn(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(plan.payload),
        // A stalled server must not hold a sync (or the connect command) open.
        signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
      });
    } catch (err) {
      const reason = networkReason(err);
      return { error: `Cannot reach ${url}: ${networkText(reason, io.lang ?? 'en', new URL(url).host)}`, reason };
    }

    let body: { accepted?: number; error?: string; resetCredit?: boolean; history?: boolean; off?: unknown; resend?: boolean } = {};
    try {
      body = (await response.json()) as typeof body;
    } catch {
      // Optional JSON response
    }
    // Validate after acquiring the same lock as connect/disconnect, including for a late 401.
    if (response.status === 401 && body.error === 'token_revoked' && settings.savedTarget === target) {
      const removed = await withHomeLock(homeDir, () => {
        if (linkTarget(readCliConfig(cliConfigPath(homeDir))) !== target) return null;
        return forgetThisComputer(homeDir, io, { why: 'removed' });
      });
      if (removed) io.stdout('This computer was removed from your account. Stopped the background sync and deleted its settings.');
      return 'uninstalled';
    }
    // Whether its owner has reset credits on (#246): the live sync then reads them and asks for uses.
    if (live) noteResetSwitch(live.memo, response.status, body);
    if (!response.ok) return { error: describePushFailure(response.status, body.error), reason: 'server' };
    let again = false;
    // An ad hoc push to another target must leave this PC's linked state alone.
    if (!settings.savedTarget || settings.savedTarget === target) {
      const marks = recordPush(state, bundle.payload, {
        target, nowMs: bundle.collectedAt, full: plan.full, tokenKeys: kept.tokenKeys, models: plan.models,
        off: readOff(body.off), resend: body.resend === true,
      });
      again = marks.lastFullAt === 0;
      if (settings.savedTarget) marks.terminal = terminalLimits(bundle.payload);
      const saved = await withHomeLock(homeDir, () => {
        if (linkTarget(readCliConfig(cliConfigPath(homeDir))) !== settings.savedTarget) return false;
        writeSyncState(stateFile, marks);
        return true;
      });
      if (!saved) return 'uninstalled';
    }
    pushedThisRun = true;
    // The server wants this PC's older days (its `history-backfill` switch): a process of its own sends them.
    if (live && body.history === true) {
      startHistory({
        homeDir,
        key: historyKey(target, bundle.payload.deviceId),
        nowMs: bundle.collectedAt,
        command: [
          process.execPath,
          process.argv[1] ?? '',
          'collect',
          '--push',
          '--history',
          '--log',
          path.join(homeDir, '.ai-usage-widget', 'sync.log'),
          ...(parsed.homeDir ? ['--home', parsed.homeDir] : []),
          ...(settings.pinnedDeviceId ? ['--device-id', settings.pinnedDeviceId] : []),
        ],
        env: { AI_USAGE_ENDPOINT: settings.server, ...(settings.token ? { AI_USAGE_INGEST_TOKEN: settings.token } : {}) },
        spawn: io.spawnDetached,
      });
    }
    pushResult = {
      status: response.status,
      accepted: body.accepted,
      bucketsSent: plan.bucketsSent,
      full: plan.full,
      again,
      latestCli: Number(response.headers.get('x-ai-usage-cli')) || undefined,
    };
  }
  return { bundle, ...(pushResult ? { pushResult } : {}) };
}

async function runOnce(parsed: ParsedCollectArgs, settings: ResolvedSettings, io: CliIo): Promise<number | 'uninstalled'> {
  const round = await collectAndPush(parsed, settings, io);
  if (round === 'uninstalled') return round;
  if ('error' in round) {
    io.stderr(round.error);
    return 1;
  }
  const { bundle, pushResult } = round;
  if (parsed.json) {
    const output = {
      mode: parsed.push && !parsed.dryRun ? 'push' : 'dry-run',
      collectedAt: bundle.collectedAt,
      payload: bundle.payload,
      results: bundle.results,
      ...(pushResult ? { pushResult } : {}),
    };
    assertNoSensitiveData(output);
    io.stdout(JSON.stringify(output, null, 2));
    return 0;
  }

  for (const line of describeCollection(bundle, settings.accountLabel, io.lang, paint(io.color))) io.stdout(line);
  if (pushResult) {
    io.stdout(
      `Pushed to ${buildIngestUrl(settings.server)}: HTTP ${pushResult.status}, ${pushResult.accepted ?? 0} snapshot(s) accepted, ` +
        `${pushResult.bucketsSent} hourly bucket(s) sent${pushResult.full ? ' (full)' : ' (changed hours only)'}`,
    );
  }
  return 0;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done);
  });
}

/** Flags win over environment variables, which win over the saved config file. */
function resolveSettings(parsed: ParsedCollectArgs): ResolvedSettings {
  const saved = readCliConfig(cliConfigPath(parsed.homeDir));
  const accountLabel = parsed.accountLabel ?? saved.accountLabel;
  return {
    savedTarget: linkTarget(saved),
    server: parsed.endpoint ?? process.env.AI_USAGE_ENDPOINT ?? saved.server ?? DEFAULT_SERVER_URL,
    token: parsed.token ?? process.env.AI_USAGE_INGEST_TOKEN ?? saved.token,
    accountLabel,
    accountKey:
      parsed.accountKey ??
      (parsed.accountLabel ? deriveAccountKey(parsed.accountLabel) : undefined) ??
      saved.accountKey ??
      (accountLabel ? deriveAccountKey(accountLabel) : undefined),
    // A pinned id (the flag, or cli-config.json as the Windows app writes it) first, else this PC's kept one.
    deviceId: parsed.deviceId ?? saved.deviceId ?? stableDeviceId(parsed.homeDir ?? os.homedir()),
    pinnedDeviceId: parsed.deviceId ?? saved.deviceId,
  };
}

/**
 * The live sync's last failed round, `{ at, reason }`, for the Mac and Windows apps' 아직 보내지 못했어요
 * (item 94). Gone once a round sends.
 */
export const syncErrorPath = (homeDir: string) => path.join(homeDir, '.ai-usage-widget', 'sync-error.json');

function noteSyncError(homeDir: string, reason: SyncFailure | null): void {
  try {
    if (reason) fs.writeFileSync(syncErrorPath(homeDir), `${JSON.stringify({ at: Date.now(), reason })}\n`, { mode: 0o600 });
    else fs.rmSync(syncErrorPath(homeDir), { force: true });
  } catch {
    // A note for the apps only: the sync goes on without it.
  }
}

/** `connect`'s first sync: everything once, described for the person waiting at the terminal. */
async function firstSync(homeDir: string, io: CliIo, onCollected: (meters: string[]) => void): Promise<FirstSync> {
  const parsed = parseCliArgs(['collect', '--push', '--full', '--home', homeDir]);
  const settings = resolveSettings(parsed);
  const round = await collectAndPush(parsed, settings, io, undefined, onCollected);
  if (round === 'uninstalled') {
    onCollected([]);
    return { error: 'this computer was removed from your account' };
  }
  if ('error' in round) return round;
  const lang = io.lang ?? 'en';
  return {
    lines: describeCollection(round.bundle, settings.accountLabel, lang, paint(io.color)),
    summary: summarizeSent(round.bundle.payload, lang),
    accepted: COLLECT_TEXT[lang].accepted(round.pushResult?.accepted ?? 0, round.pushResult?.bucketsSent ?? 0),
  };
}

function terminalColumns(): number | undefined {
  const columns = process.stdout.columns || Number(process.env.COLUMNS);
  return Number.isSafeInteger(columns) && columns > 0 ? columns : undefined;
}

export async function runCli(
  argv: string[],
  io: CliIo = {
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
    // Reading the numeric line needs no locale lookup (Intl starts ICU on every invocation).
    lang: argv[0] === 'statusline' && (!argv[1] || argv[1] === '--claude') ? undefined : detectLang(),
    columns: terminalColumns(),
    color: Boolean(process.stdout.isTTY || (argv[0] === 'statusline' && argv[1] === '--claude')) &&
      process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb',
  },
): Promise<number> {
  if (argv[0] === '--version') {
    io.stdout(String(CLI_VERSION));
    return 0;
  }
  if (argv[0] === 'statusline') {
    const home = os.homedir();
    const action = argv[1];
    if (argv.length === 1 || (argv.length === 2 && action === '--claude')) {
      // Claude supplies COLUMNS but reserves space for the gutter and clips overflowing text.
      const columns = action === '--claude' && io.columns ? Math.max(1, io.columns - 4) : io.columns;
      // A previous process can finish writing after reconnect. Verify the current link on every read.
      const state = readSyncState(syncStatePath(home));
      const limits = state?.target === linkTarget(readCliConfig(cliConfigPath(home))) ? state.terminal : undefined;
      io.stdout(terminalStatus(limits ?? [], { ...io, columns }));
      return 0;
    }
    if (argv.length === 2 && (action === 'on' || action === 'off')) {
      const dir = process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
      const result = await withHomeLock(home, () =>
        configureStatusLine(action, home, dir, io.lang ?? 'en', (io.platform ?? process.platform) === 'win32'),
      ).catch(() => ({
        code: 1,
        message: io.lang === 'ko' ? '잠시 뒤에 상태 줄 설정을 다시 시도해 주세요.' : 'Try updating the status line again later.',
      }));
      if (result.code) io.stderr(result.message);
      else io.stdout(result.message);
      return result.code;
    }
    io.stderr('Usage: ai-usage statusline [on|off]');
    return 2;
  }
  if (argv[0] === 'connect' || argv[0] === 'disconnect') {
    const run = argv[0] === 'connect' ? runConnect : runDisconnect;
    try {
      return await run(argv.slice(1), io, {
        server: DEFAULT_SERVER_URL,
        homeDir: os.homedir(),
        sync: (homeDir, onCollected) => firstSync(homeDir, io, onCollected),
      });
    } catch (err) {
      io.stderr(`Error: ${(err as Error).message}`);
      return 2;
    }
  }

  let parsed: ParsedCollectArgs;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    io.stderr(`Error: ${(err as Error).message}`);
    return 2;
  }

  if (parsed.command === 'help') {
    io.stdout(formatHelp());
    return 0;
  }

  const configFile = cliConfigPath(parsed.homeDir);
  const settings = resolveSettings(parsed);

  if (parsed.saveConfig) {
    const home = parsed.homeDir ?? os.homedir();
    await withHomeLock(home, () => {
      if (linkTarget(readCliConfig(configFile)) !== linkTarget(settings)) fs.rmSync(syncStatePath(home), { force: true });
      writeCliConfig(configFile, {
        server: settings.server,
        ...(settings.token ? { token: settings.token } : {}),
        ...(settings.accountLabel ? { accountLabel: settings.accountLabel } : {}),
        ...(settings.accountKey ? { accountKey: settings.accountKey } : {}),
        ...(settings.pinnedDeviceId ? { deviceId: settings.pinnedDeviceId } : {}),
      });
      settings.savedTarget = linkTarget(settings);
    });
    io.stderr(`Saved server, token and account to ${configFile} (mode 0600)`);
  }

  if (parsed.history) {
    return runHistory({
      homeDir: parsed.homeDir ?? os.homedir(),
      ingestUrl: buildIngestUrl(settings.server),
      token: settings.token,
      deviceId: settings.deviceId!,
      key: historyKey(syncTarget(settings.server, settings.token), settings.deviceId!),
      off: readSyncState(syncStatePath(parsed.homeDir ?? os.homedir()))?.off,
      stderr: io.stderr,
      fetchImpl: io.fetchImpl,
    });
  }

  if (!parsed.watchSeconds && !parsed.live) {
    const code = await runOnce(parsed, settings, io);
    return code === 'uninstalled' ? 0 : code;
  }

  const stop = new AbortController();
  const onSignal = () => {
    stop.abort();
    // A round still waiting on the network or a child process does not hold the job past this.
    if (parsed.live) setTimeout(() => process.exit(0), 5_000).unref();
  };
  io.signal?.addEventListener('abort', onSignal);
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  if (parsed.live) {
    const homeDir = parsed.homeDir ?? os.homedir();
    const memo: LimitsMemo = {};
    // Only the CLI a connect installed updates itself and its background job, never a checkout's build.
    const installed = path.resolve(process.argv[1] ?? '') === installedCli(homeDir);
    if (installed) await refreshBackgroundJob(homeDir, io);
    let checkAt = (readUpdateState(homeDir).checkedAt ?? 0) + UPDATE_CHECK_MS;
    let tried = 0; // the version the site named that was tried: not again before the daily check
    try {
      return await runLive({
        homeDir,
        dirs: () => localLogDirs(homeDir, path.resolve(homeDir) === path.resolve(os.homedir()) ? process.env : {}, readSyncState(syncStatePath(homeDir))?.off),
        signal: stop.signal,
        stderr: io.stderr,
        side: {
          everyMs: RESET_REQUESTS_EVERY_MS,
          run: () =>
            serveResetRequests({
              base: buildIngestUrl(settings.server).replace(/\/v1\/ingest$/, ''),
              token: settings.token,
              homeDir,
              memo,
              fetchImpl: io.fetchImpl,
              stderr: io.stderr,
            }),
        },
        // Windows: a log a tool holds open grows without a folder event; look at those written in the last hour.
        changed: (io.platform ?? process.platform) === 'win32' ? () => logsChangedSince(Date.now() - 3600_000) : undefined,
        round: async (refresh) => {
          const round = await collectAndPush(parsed, settings, io, { refresh, memo });
          // A round between limit refreshes with nothing new sends nothing: it says nothing either way.
          if (round !== 'uninstalled' && ('error' in round || round.pushResult)) noteSyncError(homeDir, 'error' in round ? (round.reason ?? 'server') : null);
          if (round === 'uninstalled' || 'error' in round) return round;
          if (installed && round.pushResult) {
            confirmUpdate(homeDir);
            // Once a day, or now when the site says a newer CLI is out.
            const named = round.pushResult.latestCli ?? 0;
            if ((named > CLI_VERSION && named !== tried) || Date.now() >= checkAt) {
              checkAt = Date.now() + UPDATE_CHECK_MS;
              tried = named;
              const update = await updateCli({ homeDir, server: settings.server, fetchImpl: io.fetchImpl });
              if ('installed' in update) {
                io.stderr(`${new Date().toISOString()} Updated to version ${update.installed}. Restarting.`);
                return 'restart';
              }
              if (update.skipped !== 'current') io.stderr(`${new Date().toISOString()} Update skipped: ${update.skipped}`);
            }
          }
          return { newTokens: (round.pushResult?.bucketsSent ?? 0) > 0, again: round.pushResult?.again };
        },
      });
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      io.signal?.removeEventListener('abort', onSignal);
    }
  }
  io.stderr(`Syncing every ${parsed.watchSeconds}s. Press Ctrl-C to stop.`);
  try {
    while (!stop.signal.aborted) {
      // A failed round (server restarting, Wi-Fi drop) is reported and retried next round.
      const round = await runOnce(parsed, settings, io).catch((err: unknown) => {
        io.stderr(`Sync failed: ${(err as Error).message}`);
      });
      if (round === 'uninstalled') break;
      await sleep((parsed.watchSeconds ?? DEFAULT_WATCH_SECONDS) * 1000, stop.signal);
    }
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    io.signal?.removeEventListener('abort', onSignal);
  }
  io.stderr('Stopped watching.');
  return 0;
}

export { forgetThisComputer } from './connect.js';
export { noteResetSwitch, serveResetRequests, RESET_REQUESTS_EVERY_MS } from './reset-requests.js';
export { askAgySwitch } from './agy-switch.js';
export { deviceFilePath, machineHash, stableDeviceId } from './device-id.js';
export { ALIVE_EVERY_MS, FULL_RESYNC_MS, MODEL_DAYS_EVERY_MS, keepTokenKeys, limitsUnchanged, planPush, readSyncState, recordPush, syncStatePath, syncTarget, type PushPlan, type SyncState } from './sync-state.js';
