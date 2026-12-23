import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CliIo, FirstSync } from './index.js';
import { BRAND_CONFIG } from '@ai-usage-widget/core';
import { networkReason, networkText } from './network.js';
import { withHomeLock } from './home-lock.js';
import { statusHint } from './statusline.js';
import { installedCli } from './update.js';
import { paint, type Lang } from './ui.js';

/**
 * `connect --code K7QF-2MXP`: what `curl -fsSL <site>/c/<code> | sh` runs. The one-time code was
 * issued to the signed-in person, so trading it for a token is the whole approval.
 * `connect` without a code: the PC shows a short code, the person approves it in a browser.
 * Either way the PC receives its own write-only token, a background job keeps syncing as the AI
 * tools write their logs (`collect --push --live`, see live.ts; macOS: a LaunchAgent kept alive by
 * launchd; Linux and WSL: a systemd user service, or a tagged crontab line that restarts it within
 * a minute where `systemctl --user` is unavailable; Windows: a Task Scheduler task of the user's own
 * that does the same), and the first sync runs right away. `disconnect` undoes all
 * of it, and so does pressing Remove on the dashboard: the next sync hears `token_revoked` and
 * calls `forgetThisComputer`.
 */

export const LAUNCH_AGENT_LABEL = 'com.ai-usage-widget.sync';
/** The Mac app's own job (packages/mac Connection.swift): while it is loaded, the app sends for this Mac. */
export const MAC_APP_AGENT_LABEL = 'app.aiusage.mac.sync';
/** The Windows app's live sync (packages/windows sync.rs) runs the Node inside the app's package. */
const WINDOWS_APP_NODE = /\\WindowsApps\\[^\\]+\\node\\node\.exe$/i;
export const SYSTEMD_UNIT = 'ai-usage-sync';
export const CRON_TAG = '# ai-usage-widget-sync';
/** Task Scheduler names are shared by everyone on the PC: each Windows user gets their own task. */
export const windowsTaskName = () => `ai-usage-widget-sync-${os.userInfo().username}`;
/** The first sync's cap: past it the background job takes over and the prompt comes back. */
export const FIRST_SYNC_TIMEOUT_MS = 20_000;
const EXCHANGE_TIMEOUT_MS = 15_000;
/** `connect` could not reach the site (its line said why): the scripts tell the connect screen (`reason=network`). */
export const EXIT_NETWORK = 3;

const TEXT = {
  en: {
    connected: `Connected to ${BRAND_CONFIG.name}`,
    numbersOnly: 'Numbers only. Never email addresses, prompts, code or credentials.',
    scheduler: (what: string) => `Background sync is on (${what}). It runs while you use your AI tools.`,
    macApp: `The ${BRAND_CONFIG.name} app sends this Mac's usage from here on.`,
    windowsApp: `The ${BRAND_CONFIG.name} app sends this PC's usage from here on.`,
    noScheduler: "Couldn't set up background sync on this computer. To keep syncing, run: ai-usage collect --push --live",
    collecting: 'Reading and sending your current usage... (a few seconds if the logs are large)',
    failed: (why: string) => `First sync failed: ${why}`,
    deferred: 'Your logs are large, so the background job will finish the first sync. It will show up on the dashboard shortly.',
    tooSlow: `The first sync didn't finish within ${FIRST_SYNC_TIMEOUT_MS / 1000} seconds.`,
    done: 'All set. You can close this terminal.',
    background: 'From here on, new usage syncs in the background within a minute or two while you work.',
    dashboard: (url: string) => `Dashboard: ${url}`,
    wsl: 'WSL: this covers the AI tools you run inside WSL, while WSL is running. For tools you run on Windows itself, use the PowerShell command.',
    cannotReach: (site: string) => `Couldn't reach ${site}.`,
  },
  ko: {
    connected: `${BRAND_CONFIG.name}에 이 PC를 연결했어요`,
    numbersOnly: '사용량 숫자만 보내요. 이메일, 프롬프트, 코드, 로그인 정보는 보내지 않아요.',
    scheduler: (what: string) => `쓰는 동안 백그라운드에서 자동으로 보내도록 등록했어요 (${what})`,
    macApp: `이 Mac은 ${BRAND_CONFIG.name} 앱이 이어서 보내요`,
    windowsApp: `이 PC는 ${BRAND_CONFIG.name} 앱이 이어서 보내요`,
    noScheduler: '이 컴퓨터에는 백그라운드 작업을 등록하지 못했어요. 계속 보내려면 이 명령을 실행해 주세요: ai-usage collect --push --live',
    collecting: '지금 사용량을 읽어서 보내고 있어요... (로그가 많으면 몇 초 걸려요)',
    failed: (why: string) => `첫 데이터를 보내지 못했어요: ${why}`,
    deferred: '로그가 많아서 첫 데이터는 백그라운드에서 이어서 보낼게요. 잠시 뒤 대시보드에서 볼 수 있어요.',
    tooSlow: `첫 데이터 보내기가 ${FIRST_SYNC_TIMEOUT_MS / 1000}초 안에 끝나지 않았어요.`,
    done: '설정을 마쳤어요. 이제 이 터미널 창을 닫아도 돼요.',
    background: 'AI 도구를 쓰는 동안 백그라운드에서 1~2분 안에 새 숫자를 보내요.',
    dashboard: (url: string) => `대시보드: ${url}`,
    wsl: 'WSL: WSL 안에서 쓰는 AI 도구를 WSL이 켜져 있는 동안 읽어요. Windows에서 바로 쓰는 도구는 PowerShell 명령으로 연결해 주세요.',
    cannotReach: (site: string) => `${site}에 연결하지 못했어요.`,
  },
} satisfies Record<Lang, unknown>;

/** Runs a program (`input` goes to its stdin). Never throws: a missing program is `ok: false`. */
export type CommandRunner = (
  cmd: string,
  args: string[],
  input?: string,
) => Promise<{ ok: boolean; stdout: string; stderr: string }>;

const systemRun: CommandRunner = (cmd, args, input) =>
  new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout: 10_000, windowsHide: true }, (err, stdout, stderr) =>
      resolve({ ok: !err, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }),
    );
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input);
  });

interface ConnectArgs {
  server: string;
  homeDir: string;
  browser: boolean;
  background: boolean;
  code?: string;
}

export interface ConnectDefaults {
  server: string;
  homeDir: string;
  /** Runs one full sync for `homeDir` (the CLI's own `collect --push --full`). */
  sync?: (homeDir: string, onCollected: (meters: string[]) => void) => Promise<FirstSync>;
  /** Stands in for FIRST_SYNC_TIMEOUT_MS (tests). */
  firstSyncTimeoutMs?: number;
}

function parseConnectArgs(argv: string[], defaults: ConnectDefaults): ConnectArgs {
  const out: ConnectArgs = { server: defaults.server, homeDir: defaults.homeDir, browser: true, background: true };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if ((arg === '--server' || arg === '--endpoint') && argv[i + 1]) out.server = argv[++i]!;
    else if (arg === '--code' && argv[i + 1]) out.code = argv[++i]!.trim().toUpperCase();
    else if (arg === '--home' && argv[i + 1]) out.homeDir = argv[++i]!;
    else if (arg === '--no-browser') out.browser = false;
    else if (arg === '--no-background') out.background = false;
    else throw new Error(`Unknown flag: ${arg}`);
  }
  return out;
}

function readTextOr(file: string, fallback: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return fallback;
  }
}

function configFile(homeDir: string): string {
  return path.join(homeDir, '.ai-usage-widget', 'cli-config.json');
}

function launchAgentFile(homeDir: string): string {
  return path.join(homeDir, 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`);
}

function openInBrowser(url: string): void {
  const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  try {
    spawn(opener, [url], { stdio: 'ignore', detached: true }).on('error', () => undefined).unref();
  } catch {
    // The URL is printed too; a missing opener is not a failure.
  }
}

function systemLaunchctl(args: string[]): Promise<void> {
  return new Promise((resolve) => execFile('launchctl', args, { timeout: 10_000 }, () => resolve()));
}

function deviceHint(): string | undefined {
  return { darwin: 'macOS', linux: 'Linux', win32: 'Windows' }[process.platform as string];
}

let computerName: string | undefined;
/**
 * What this computer is called, so two Macs read apart on the connect screen (item 50): the macOS
 * Computer Name ("민수의 MacBook Pro"), else the host name without its domain. Only its owner sees it.
 */
export function deviceName(): string | undefined {
  if (computerName !== undefined) return computerName || undefined;
  let name = '';
  if (process.platform === 'darwin') {
    try {
      name = execFileSync('scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 2_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      // No Computer Name set: the host name below.
    }
  }
  computerName = name || os.hostname().split('.')[0] || '';
  return computerName || undefined;
}

function saveToken(homeDir: string, server: string, token: string): void {
  const file = configFile(homeDir);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify({ server, token }, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  // Marks from an earlier connection belong to another token: the first sync sends everything.
  fs.rmSync(path.join(homeDir, '.ai-usage-widget', 'sync-state.json'), { force: true });
}

/** `node <this CLI> collect --push --live`: the script running now (dist/cli.js, or the /connect download). */
function syncCommand(): string[] {
  const cli = path.resolve(process.argv[1] ?? fileURLToPath(new URL('./cli.js', import.meta.url)));
  return [process.execPath, cli, 'collect', '--push', '--live'];
}

/** The LaunchAgent: kept alive from login on, as a background process (throttled CPU and disk, coalesced timers). */
function launchAgentPlist(homeDir: string): string {
  const log = path.join(homeDir, '.ai-usage-widget', 'sync.log');
  const args = syncCommand().map((arg) => `<string>${xmlEscape(arg)}</string>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>${args}</array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>ProcessType</key><string>Background</string>
  <key>LowPriorityIO</key><true/>
  <key>Nice</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xmlEscape(log)}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(log)}</string>
</dict>
</plist>
`;
}

async function installLaunchAgent(homeDir: string, launchctl: (args: string[]) => Promise<void>): Promise<string> {
  const file = launchAgentFile(homeDir);
  // It waits LIVE_START_DELAY_MS before its first read, so connect's own first sync runs alone.
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, launchAgentPlist(homeDir), { mode: 0o644 });
  const domain = `gui/${os.userInfo().uid}`;
  await launchctl(['bootout', domain, file]); // replace an older copy, if any
  await launchctl(['bootstrap', domain, file]);
  return file;
}

/** The Mac app's job is loaded for this user, and this is the user's own home (not a `--home` test). */
async function macAppSyncs(homeDir: string, run: CommandRunner): Promise<boolean> {
  if (path.resolve(homeDir) !== os.homedir()) return false;
  return (await run('launchctl', ['print', `gui/${os.userInfo().uid}/${MAC_APP_AGENT_LABEL}`])).ok;
}

/**
 * The Windows app's live sync holds this home (live.pid is its Node, inside the app's package), and
 * this is the user's own home: its pid, else 0.
 */
async function windowsAppSyncs(homeDir: string, run: CommandRunner): Promise<number> {
  if (path.resolve(homeDir) !== os.homedir()) return 0;
  const pid = livePidIn(path.join(homeDir, '.ai-usage-widget'));
  if (pid <= 0) return 0;
  const res = await run('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).Path`]);
  return res.ok && WINDOWS_APP_NODE.test(res.stdout.trim()) ? pid : 0;
}

const xmlEscape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function removeLaunchAgent(homeDir: string, launchctl: (args: string[]) => Promise<void>): Promise<boolean> {
  const file = launchAgentFile(homeDir);
  if (!fs.existsSync(file)) return false;
  // The file goes first: when the job removes itself (token_revoked), bootout ends this process.
  fs.rmSync(file, { force: true });
  await launchctl(['bootout', `gui/${os.userInfo().uid}/${LAUNCH_AGENT_LABEL}`]);
  return true;
}

function systemdFiles(homeDir: string): { service: string; timer: string } {
  const dir = path.join(homeDir, '.config', 'systemd', 'user');
  return { service: path.join(dir, `${SYSTEMD_UNIT}.service`), timer: path.join(dir, `${SYSTEMD_UNIT}.timer`) };
}

/** systemd's ExecStart quoting: double quotes, backslash escapes, `%` doubled (it starts a specifier). */
const systemdQuote = (arg: string) => `"${arg.replace(/(["\\])/g, '\\$1').replace(/%/g, '%%')}"`;
const shellQuote = (arg: string) => `'${arg.replace(/'/g, `'\\''`)}'`;

/** Every line of the crontab, or null when it cannot be read (an empty crontab is []). */
async function readCrontab(run: CommandRunner): Promise<string[] | null> {
  const res = await run('crontab', ['-l']);
  if (res.ok) return res.stdout.split('\n').filter((line) => line.length > 0);
  return /no crontab/i.test(res.stderr) ? [] : null;
}

/**
 * Linux and WSL: a systemd user service kept running, else one tagged crontab line that starts the
 * live sync every minute (a copy already running keeps it, see live.ts). Returns what was installed.
 * The crontab is only rewritten when it could be read, so other lines are never lost.
 */
const systemdService = () =>
  '[Unit]\nDescription=AI Usage Widget sync (numbers only)\n\n' +
  `[Service]\nType=simple\nExecStart=${syncCommand().map(systemdQuote).join(' ')}\nRestart=always\nRestartSec=60\n` +
  'Nice=10\nIOSchedulingClass=idle\n\n[Install]\nWantedBy=default.target\n';

const cronEntry = (homeDir: string) =>
  `* * * * * ${syncCommand().map(shellQuote).join(' ')} >> ${shellQuote(path.join(homeDir, '.ai-usage-widget', 'sync.log'))} 2>&1 ${CRON_TAG}`;

async function installLinuxJob(homeDir: string, run: CommandRunner): Promise<string | null> {
  const { service, timer } = systemdFiles(homeDir);
  await stopSystemdJob(run, timer); // the 5-minute timer of an earlier version
  fs.mkdirSync(path.dirname(service), { recursive: true });
  fs.writeFileSync(service, systemdService());
  if (
    (await run('systemctl', ['--user', 'daemon-reload'])).ok &&
    (await run('systemctl', ['--user', 'enable', '--now', `${SYSTEMD_UNIT}.service`])).ok
  ) {
    return 'systemd user service';
  }
  fs.rmSync(service, { force: true });

  const lines = await readCrontab(run);
  if (!lines) return null;
  const next = [...lines.filter((line) => !line.includes(CRON_TAG)), cronEntry(homeDir)];
  if (!(await run('crontab', ['-'], `${next.join('\n')}\n`)).ok) return null;
  // A crontab with no cron daemon (WSL without systemd, a container) never runs: say so.
  return (await run('pgrep', ['-x', 'cron'])).ok || (await run('pgrep', ['-x', 'crond'])).ok ? 'crontab' : null;
}

/** Disables and deletes one unit file. `--no-block`: the service may be the process asking. */
async function stopSystemdJob(run: CommandRunner, file: string): Promise<boolean> {
  if (!fs.existsSync(file)) return false;
  await run('systemctl', ['--user', 'disable', '--now', '--no-block', path.basename(file)]);
  fs.rmSync(file, { force: true });
  return true;
}

async function removeLinuxJob(homeDir: string, run: CommandRunner): Promise<boolean> {
  const { service, timer } = systemdFiles(homeDir);
  let removed = await stopSystemdJob(run, timer);
  if (await stopSystemdJob(run, service)) removed = true;
  if (removed) await run('systemctl', ['--user', 'daemon-reload']);
  const lines = await readCrontab(run);
  if (lines?.some((line) => line.includes(CRON_TAG))) {
    const kept = lines.filter((line) => !line.includes(CRON_TAG));
    await run('crontab', ['-'], kept.length > 0 ? `${kept.join('\n')}\n` : '');
    removed = true;
  }
  return removed;
}

/** Windows command-line quoting for a path or word (no `"` can occur in a Windows path). */
const winQuote = (arg: string) => `"${arg}"`;

/**
 * Windows: one Task Scheduler task of this user's own, so no administrator and no prompt. It
 * starts at sign-in and every minute; while a run is going the next is skipped (IgnoreNew), so a
 * sync that died is back within a minute, as launchd's KeepAlive does. Below-normal priority, kept
 * on battery, no time limit. `conhost --headless` runs node with no console window (and stays up
 * while it runs, so the task counts as running); with no console, `--log` puts what the sync says
 * in sync.log, like the LaunchAgent's StandardErrorPath. Each argument is quoted on its own: conhost
 * re-quotes the line it passes on, so a cmd.exe `/s /c ""…""` line would arrive broken.
 */
function windowsTaskXml(command: string[], log: string, user: string, atLogon: boolean): string {
  const line = [...command, '--log', log].map(winQuote).join(' ');
  const logon = `\n    <LogonTrigger><Enabled>true</Enabled><UserId>${xmlEscape(user)}</UserId></LogonTrigger>`;
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>${xmlEscape(BRAND_CONFIG.name)} sync: usage numbers only</Description></RegistrationInfo>
  <Triggers>${atLogon ? logon : ''}
    <TimeTrigger><Enabled>true</Enabled><StartBoundary>2020-01-01T00:00:00</StartBoundary><Repetition><Interval>PT1M</Interval></Repetition></TimeTrigger>
  </Triggers>
  <Principals><Principal id="Author"><UserId>${xmlEscape(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>
  </Settings>
  <Actions Context="Author"><Exec><Command>conhost.exe</Command><Arguments>${xmlEscape(`--headless ${line}`)}</Arguments></Exec></Actions>
</Task>
`;
}

/** Ends the live sync recorded in live.pid (never this process): what bootout does on macOS. */
function endLiveSync(pid: number): void {
  if (pid <= 0 || pid === process.pid) return;
  try {
    process.kill(pid);
  } catch {
    // Already gone.
  }
}

const livePidIn = (dir: string) => Number.parseInt(readTextOr(path.join(dir, 'live.pid'), ''), 10) || 0;

/** The task as schtasks reads it (UTF-16). The file it was made from stays as `sync-task.xml`, to compare against later. */
function windowsTaskFile(homeDir: string, atLogon: boolean): Buffer {
  const user = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${os.userInfo().username}` : os.userInfo().username;
  const log = path.join(homeDir, '.ai-usage-widget', 'sync.log');
  return Buffer.from(`\ufeff${windowsTaskXml(syncCommand(), log, user, atLogon)}`, 'utf16le');
}

const windowsTaskRecord = (homeDir: string) => path.join(homeDir, '.ai-usage-widget', 'sync-task.xml');

async function installWindowsTask(homeDir: string, run: CommandRunner): Promise<string | null> {
  const dir = path.join(homeDir, '.ai-usage-widget');
  endLiveSync(livePidIn(dir)); // an earlier connection's, still running the old CLI
  const xml = windowsTaskRecord(homeDir);
  fs.mkdirSync(dir, { recursive: true });
  const create = async (atLogon: boolean) => {
    fs.writeFileSync(xml, windowsTaskFile(homeDir, atLogon));
    return (await run('schtasks', ['/Create', '/TN', windowsTaskName(), '/XML', xml, '/F'])).ok;
  };
  // Where a sign-in trigger is refused without an administrator, the every-minute trigger alone
  // still starts it within a minute of signing in (it only runs while the user is signed in).
  if (!(await create(true)) && !(await create(false))) {
    fs.rmSync(xml, { force: true });
    return null;
  }
  await run('schtasks', ['/Run', '/TN', windowsTaskName()]); // now, not at the next minute
  return 'Windows Task Scheduler';
}

/** Deletes the task and ends the sync it started (`pid` from live.pid; never this process). */
async function removeWindowsTask(run: CommandRunner, pid: number): Promise<boolean> {
  if (!(await run('schtasks', ['/Query', '/TN', windowsTaskName()])).ok) return false;
  await run('schtasks', ['/Delete', '/TN', windowsTaskName(), '/F']);
  endLiveSync(pid);
  return true;
}

const isLinuxLike = (platform: NodeJS.Platform) => platform !== 'darwin' && platform !== 'win32';

const spawnDetached = (cmd: string, args: string[]) => spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref();

/**
 * The live sync calls this at start: a CLI an update installed may define its background job
 * differently (a new flag, a new setting). Only what differs is written again, so on every other
 * start it does nothing.
 */
export async function refreshBackgroundJob(homeDir: string, io: CliIo): Promise<void> {
  const platform = io.platform ?? process.platform;
  const run = io.run ?? systemRun;
  if (platform === 'darwin') {
    const file = launchAgentFile(homeDir);
    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') === launchAgentPlist(homeDir)) return;
    fs.writeFileSync(file, launchAgentPlist(homeDir));
    // launchd reads a plist when it loads it, and booting this job out ends this process: reload from outside it.
    const domain = `gui/${os.userInfo().uid}`;
    (io.spawnDetached ?? spawnDetached)('/bin/sh', ['-c', `sleep 2; launchctl bootout ${domain}/${LAUNCH_AGENT_LABEL}; launchctl bootstrap ${domain} "$0"`, file]);
  } else if (platform === 'win32') {
    const record = windowsTaskRecord(homeDir);
    if (!fs.existsSync(record)) return;
    const current = fs.readFileSync(record);
    if (current.equals(windowsTaskFile(homeDir, true)) || current.equals(windowsTaskFile(homeDir, false))) return;
    await installWindowsTask(homeDir, run);
  } else {
    const { service } = systemdFiles(homeDir);
    if (fs.existsSync(service)) {
      if (fs.readFileSync(service, 'utf8') !== systemdService()) await installLinuxJob(homeDir, run);
      return;
    }
    const lines = await readCrontab(run);
    if (lines?.some((line) => line.includes(CRON_TAG)) && !lines.includes(cronEntry(homeDir))) await installLinuxJob(homeDir, run);
  }
}

/**
 * Leaves nothing behind: the background job, the token, the sync marks and the downloaded CLI.
 * Other files in `~/.ai-usage-widget/` (a self-hosted server's database) are not this PC's link
 * and stay.
 */
export async function forgetThisComputer(
  homeDir: string,
  io: CliIo,
  opts: { background?: boolean; why?: 'removed' | 'disconnect' } = {},
): Promise<{ removedAgent: boolean }> {
  const platform = io.platform ?? process.platform;
  // Files first: when the background job itself heard token_revoked, removing the job ends it.
  const dir = path.join(homeDir, '.ai-usage-widget');
  const livePid = livePidIn(dir);
  // Who removed the settings, for when a PC stops sending and nobody knows why (item 172).
  try {
    if (fs.existsSync(configFile(homeDir))) {
      const by = opts.why === 'removed' ? 'removed on the dashboard (token_revoked)' : 'the disconnect command';
      fs.appendFileSync(path.join(dir, 'sync.log'), `${new Date().toISOString()} cli-config.json deleted: ${by}\n`);
    }
  } catch {
    // No log is no reason to keep the token.
  }
  for (const file of ['cli-config.json', 'sync-state.json', 'sync-error.json', 'live.pid', 'update.json', 'sync-task.xml', ...['ai-usage.mjs', 'ai-usage.prev.mjs', 'ai-usage.next.mjs'].map((name) => path.join('bin', name))]) {
    fs.rmSync(path.join(dir, file), { force: true });
  }
  try {
    fs.rmdirSync(path.join(dir, 'bin')); // only when empty
  } catch {
    // Not there, or holds something else: leave it.
  }
  try {
    // The Node.js the connect command fetched (item 94). Windows keeps a running node.exe: then it stays.
    fs.rmSync(path.join(dir, 'node'), { recursive: true, force: true });
  } catch {
    // Still running: a later disconnect, or the person, removes it.
  }
  const removedAgent =
    opts.background === false
      ? false
      : (await removeLaunchAgent(homeDir, io.launchctl ?? systemLaunchctl)) ||
        (isLinuxLike(platform) && (await removeLinuxJob(homeDir, io.run ?? systemRun))) ||
        (platform === 'win32' && (await removeWindowsTask(io.run ?? systemRun, livePid)));
  return { removedAgent };
}

/** The result, or 'timeout' after `ms`. The timer never outlives the race. */
async function within<T>(work: Promise<T>, ms: number): Promise<T | 'timeout'> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Token saved: start the background job, send once now and say what was sent, so both the
 * terminal and the waiting web page show proof. Always ends with the prompt back: a slow first
 * sync is handed to the background job after FIRST_SYNC_TIMEOUT_MS.
 */
async function finishConnect(args: ConnectArgs, io: CliIo, defaults: ConnectDefaults, base: string): Promise<number> {
  const platform = io.platform ?? process.platform;
  const t = TEXT[io.lang ?? 'en'];
  const p = paint(io.color);
  io.stdout(`${p.ok('✓')} ${p.bold(t.connected)}`);
  io.stdout(`  ${p.dim(t.numbersOnly)}`);

  let scheduler: string | null = null;
  let appSends: string | null = null;
  let appPid = 0;
  if (args.background && platform === 'darwin' && (await macAppSyncs(args.homeDir, io.run ?? systemRun))) {
    // The app's job already sends for this home: it starts again to read the token saved just now.
    await (io.run ?? systemRun)('launchctl', ['kickstart', '-k', `gui/${os.userInfo().uid}/${MAC_APP_AGENT_LABEL}`]);
    scheduler = MAC_APP_AGENT_LABEL;
    appSends = t.macApp;
  } else if (args.background && platform === 'win32' && (appPid = await windowsAppSyncs(args.homeDir, io.run ?? systemRun))) {
    // Ended, the app starts its sync again on its own, which reads the token saved just now.
    endLiveSync(appPid);
    scheduler = BRAND_CONFIG.name;
    appSends = t.windowsApp;
  } else if (args.background && platform === 'darwin') {
    await installLaunchAgent(args.homeDir, io.launchctl ?? systemLaunchctl);
    scheduler = 'macOS launchd';
  } else if (args.background && isLinuxLike(platform)) {
    scheduler = await installLinuxJob(args.homeDir, io.run ?? systemRun);
  } else if (args.background && platform === 'win32') {
    scheduler = await installWindowsTask(args.homeDir, io.run ?? systemRun);
  }
  if (scheduler) io.stdout(`${p.ok('✓')} ${appSends ?? t.scheduler(scheduler)}`);
  else if (args.background) io.stdout(`${p.fail('!')} ${t.noScheduler}`);
  if (platform === 'linux' && process.env.WSL_DISTRO_NAME) io.stdout(`  ${p.dim(t.wsl)}`);

  let meters: string[] = [];
  let sent = false;
  if (defaults.sync) {
    io.stdout(`${p.dim('→')} ${t.collecting}`);
    // Keep local readings available even if the upload stalls or fails.
    const work = defaults.sync(args.homeDir, (lines) => { meters = lines; }).catch((err: unknown): FirstSync => ({ error: (err as Error).message }));
    const first = await within(work, defaults.firstSyncTimeoutMs ?? FIRST_SYNC_TIMEOUT_MS);
    if (first === 'timeout') {
      // The background job is already running and reads the logs on its own, holding none of this terminal.
      io.stdout(`${p.dim('→')} ${scheduler ? t.deferred : t.tooSlow}`);
    } else if ('error' in first) {
      io.stdout(`${p.fail('✗')} ${t.failed(first.error)}`);
    } else {
      io.stdout('');
      sent = true;
      for (const line of first.lines) io.stdout(line);
      io.stdout('');
      io.stdout(`${p.ok('✓')} ${p.bold(first.summary)}`);
      io.stdout(`  ${p.dim(first.accepted)}`);
    }
  }

  io.stdout('');
  io.stdout(p.bold(t.done));
  for (const line of meters) io.stdout(line);
  if (sent && meters.length && path.resolve(process.argv[1] ?? '') === installedCli(args.homeDir)) {
    const label = io.lang === 'ko' ? 'Claude Code 상태 줄 켜기' : 'Enable in Claude Code';
    io.stdout(p.dim(label + '  ' + statusHint(args.homeDir, 'on', platform === 'win32')));
  }
  if (scheduler) io.stdout(t.background);
  io.stdout(t.dashboard(base));
  return 0;
}

/** The site never answered: says why, in words a person can act on. */
function unreachable(io: CliIo, base: string, err: unknown): number {
  const lang = io.lang ?? 'en';
  io.stderr(`${TEXT[lang].cannotReach(base)} ${networkText(networkReason(err), lang, new URL(base).host)}`);
  return EXIT_NETWORK;
}

async function connectWithCode(args: ConnectArgs, io: CliIo, defaults: ConnectDefaults): Promise<number> {
  const base = args.server.replace(/\/+$/, '');
  let res: Response;
  try {
    res = await (io.fetchImpl ?? fetch)(`${base}/v1/connect/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: args.code, deviceHint: deviceHint(), deviceName: deviceName() }),
      signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
    });
  } catch (err) {
    return unreachable(io, base, err);
  }
  const body = (await res.json().catch(() => ({}))) as { ingestToken?: string; error?: string };
  if (!res.ok || !body.ingestToken) {
    io.stderr(
      res.status === 410 || res.status === 400
        ? `This connect command has expired or was already used. Open ${base} for a new one.`
        : `Could not connect (HTTP ${res.status}${body.error ? `, ${body.error}` : ''}).`,
    );
    return 1;
  }
  await withHomeLock(args.homeDir, () => saveToken(args.homeDir, base, body.ingestToken!));
  return finishConnect(args, io, defaults, base);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runConnect(argv: string[], io: CliIo, defaults: ConnectDefaults): Promise<number> {
  const args = parseConnectArgs(argv, defaults);
  if (args.code) return connectWithCode(args, io, defaults);
  const fetchFn = io.fetchImpl ?? fetch;
  const base = args.server.replace(/\/+$/, '');

  let code: { deviceCode: string; userCode: string; verificationUrl?: string; intervalSeconds: number; expiresInSeconds: number };
  try {
    const res = await fetchFn(`${base}/v1/device/code`, { method: 'POST' });
    if (!res.ok) {
      io.stderr(`This server does not offer sign-in (HTTP ${res.status}). Use --server with your site's address.`);
      return 1;
    }
    code = (await res.json()) as typeof code;
  } catch (err) {
    return unreachable(io, base, err);
  }

  const link = code.verificationUrl ?? `${base}/?connect=${code.userCode}`;
  io.stdout(`Approve this PC in your browser: ${link}`);
  io.stdout(`Code: ${code.userCode}`);
  if (args.browser) openInBrowser(link);

  const deadline = Date.now() + code.expiresInSeconds * 1000;
  let token: string | null = null;
  while (!token && Date.now() < deadline && !io.signal?.aborted) {
    const res = await fetchFn(`${base}/v1/device/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceCode: code.deviceCode }),
    });
    const body = (await res.json().catch(() => ({}))) as { ingestToken?: string; error?: string };
    if (body.ingestToken) token = body.ingestToken;
    else if (body.error !== 'authorization_pending') break;
    else await sleep(code.intervalSeconds * 1000);
  }
  if (!token) {
    io.stderr('The code was not approved in time. Run connect again.');
    return 1;
  }

  await withHomeLock(args.homeDir, () => saveToken(args.homeDir, base, token));
  return finishConnect(args, io, defaults, base);
}

export async function runDisconnect(argv: string[], io: CliIo, defaults: ConnectDefaults): Promise<number> {
  const args = parseConnectArgs(argv, defaults);
  const file = configFile(args.homeDir);
  const before = readTextOr(file, '');
  let saved: { server?: string; token?: string } = {};
  try {
    saved = JSON.parse(before) as typeof saved;
  } catch {
    // Nothing saved: still remove the background job below.
  }
  if (saved.server && saved.token) {
    try {
      await (io.fetchImpl ?? fetch)(`${saved.server.replace(/\/+$/, '')}/v1/device/disconnect`, {
        method: 'POST',
        headers: { authorization: `Bearer ${saved.token}` },
      });
    } catch {
      io.stderr('Could not reach the server; the token stays listed under connected devices until you remove it.');
    }
  }
  const result = await withHomeLock(args.homeDir, () => {
    if (readTextOr(file, '') !== before) return null;
    return forgetThisComputer(args.homeDir, io, { background: args.background });
  });
  if (!result) {
    io.stderr('The connection changed. Kept the new settings.');
    return 1;
  }
  io.stdout(`Disconnected${result.removedAgent ? ' and stopped the background sync' : ''}.`);
  return 0;
}
