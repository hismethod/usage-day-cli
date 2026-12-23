import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { installedCli } from './update.js';
import type { Lang } from './ui.js';

const messages = {
  en: {
    on: 'Usage.day is on in Claude Code. To turn it off, run',
    off: 'The Usage.day status line is off.',
    conflict: 'Kept your Claude Code statusLine. Run statusline directly to see usage.',
    invalid: 'Check your Claude Code settings and try again. Your settings were left in place.',
  },
  ko: {
    on: 'Claude Code에 사용률을 표시해요. 끄려면 다음 명령을 실행하세요.',
    off: 'Claude Code에서 Usage.day 표시를 껐어요.',
    conflict: '기존 Claude Code 상태 줄을 유지했어요. 사용률은 statusline 명령으로 볼 수 있어요.',
    invalid: 'Claude Code 설정을 확인하고 다시 시도해 주세요. 기존 설정은 그대로예요.',
  },
};

export function statusHint(home: string, action: 'on' | 'off', windows: boolean): string {
  const portable = path.join(home, '.ai-usage-widget', 'node', windows ? 'node.exe' : 'node');
  const node = path.resolve(process.execPath) !== portable ? 'node'
    : windows ? '& "$HOME/.ai-usage-widget/node/node.exe"' : '~/.ai-usage-widget/node/node';
  const cli = windows ? '"$HOME/.ai-usage-widget/bin/ai-usage.mjs"' : '~/.ai-usage-widget/bin/ai-usage.mjs';
  return node + ' ' + cli + ' statusline ' + action;
}

/** Absolute paths: Claude starts in an arbitrary project and need not inherit the installer's PATH. */
export function statusCommand(node: string, cli: string, windows: boolean): string {
  if (/[\r\n]/.test(node + cli)) throw new Error('Invalid path');
  if (!windows) {
    const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
    return quote(node) + ' ' + quote(cli) + ' statusline --claude';
  }
  // Claude runs Git Bash or PowerShell. Both pass this quoted command to a clean PowerShell.
  // Do not interpolate characters that either outer shell could expand.
  if (/["$`!\u2018-\u201f]/.test(node + cli)) throw new Error('Invalid path');
  const quote = (s: string) => "'" + s.replaceAll('\\', '/').replaceAll("'", "''") + "'";
  return 'powershell.exe -NoProfile -NonInteractive -Command "& ' + quote(node) + ' ' + quote(cli) + ' statusline --claude"';
}

const digest = (s: string) => createHash('sha256').update(s).digest('hex');

function read(file: string): string | undefined {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile()) throw new Error('Expected a regular file');
  return fs.readFileSync(file, 'utf8');
}

/** Never install implicitly. Remember a digest, not a copy of the user's settings or their paths. */
export function configureStatusLine(
  action: 'on' | 'off', home: string, dir: string, lang: Lang, windows: boolean,
): { code: number; message: string } {
  const t = messages[lang];
  const file = path.join(dir, 'settings.json');
  const owner = path.join(home, '.ai-usage-widget', 'statusline-' + digest(file).slice(0, 16));
  try {
    if (!path.isAbsolute(dir)) throw new Error('Expected an absolute config directory');
    const before = read(file);
    const raw = before ?? '{}\n';
    const settings = JSON.parse(raw);
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('Expected an object');
    const exists = Object.hasOwn(settings, 'statusLine');
    if (exists && read(owner) !== digest(JSON.stringify(settings.statusLine))) return { code: 1, message: t.conflict };
    const on = action === 'on';
    if (exists !== on) {
      let after: string;
      const start = raw.indexOf('{') + 1;
      const newline = raw.includes('\r\n') ? '\r\n' : '\n';
      const field = (line: unknown) => newline + '  "statusLine": ' + JSON.stringify(line);
      if (on) {
        const cli = installedCli(home);
        if (!fs.existsSync(cli)) throw new Error('Connect this PC first');
        settings.statusLine = { type: 'command', command: statusCommand(process.execPath, cli, windows) };
        const comma = Object.keys(settings).length > 1 ? ',' : '';
        after = raw.slice(0, start) + field(settings.statusLine) + comma + raw.slice(start);
        fs.writeFileSync(owner, digest(JSON.stringify(settings.statusLine)), { mode: 0o600 });
      } else {
        const added = field(settings.statusLine);
        delete settings.statusLine;
        const prefix = added + (Object.keys(settings).length ? ',' : '');
        // Preserve formatting byte for byte on a round trip. Claude may have rewritten the file.
        after = raw.startsWith(prefix, start)
          ? raw.slice(0, start) + raw.slice(start + prefix.length)
          : JSON.stringify(settings, null, 2) + newline;
      }
      const temp = file + '.' + randomUUID();
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        JSON.parse(after);
        fs.writeFileSync(temp, after, { mode: 0o600, flag: 'wx' });
        if (read(file) !== before) throw new Error('Concurrent edit');
        fs.renameSync(temp, file);
      } finally {
        fs.rmSync(temp, { force: true });
      }
    }
    if (!on) fs.rmSync(owner, { force: true });
    return { code: 0, message: on ? t.on + '\n' + statusHint(home, 'off', windows) : t.off };
  } catch {
    return { code: 1, message: t.invalid };
  }
}
