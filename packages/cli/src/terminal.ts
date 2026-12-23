import {
  ALL_ACCOUNTS_KEY,
  DEFAULT_STALE_THRESHOLD_MS,
  PROVIDER_GROUP_LABELS,
  limitModel,
  resolveProviderGroup,
  type IngestPayload,
} from '@ai-usage-widget/core';

/** Only these fields enter the terminal cache. Account order supplies the numbers for repeated services. */
export interface TerminalLimit {
  group: string;
  used: number;
  reset: number | null;
  at: number;
}

export function terminalLimits(payload: IngestPayload): TerminalLimit[] {
  const limits = new Map<string, TerminalLimit>();
  for (const s of payload.snapshots) {
    const group = resolveProviderGroup(s.providerId, s.providerGroup);
    const session = s.windows.find((w) => /^session_\d{1,2}h$/.test(w.key) && !limitModel(w));
    if (!session || !Object.hasOwn(PROVIDER_GROUP_LABELS, group) || s.accountKey === ALL_ACCOUNTS_KEY) continue;
    const key = group + '/' + (s.accountKey ?? '');
    const previous = limits.get(key);
    if (!previous || previous.at < s.updatedAt) {
      limits.set(key, { group, used: Math.round(session.usedPercent), reset: session.resetsAt, at: s.updatedAt });
    }
  }
  return [...limits.values()];
}

interface Options {
  columns?: number;
  color?: boolean;
  platform?: NodeJS.Platform;
}

function rows(limits: TerminalLimit[], now: number) {
  // Read only known labels and bounded numbers even if the local file was edited or damaged.
  const valid = Array.isArray(limits) ? limits.filter((l) =>
    typeof l?.group === 'string' && Object.hasOwn(PROVIDER_GROUP_LABELS, l.group) &&
    Number.isInteger(l.used) && l.used >= 0 && l.used <= 100 && Number.isSafeInteger(l.at) &&
    (l.reset === null || (Number.isSafeInteger(l.reset) && l.reset > 0 && l.reset <= 8.64e15)),
  ) : [];
  const counts = new Map<string, number>();
  for (const { group } of valid) counts.set(group, (counts.get(group) ?? 0) + 1);
  const indices = new Map<string, number>();
  // Keep #2 even after #1 passes its reset time.
  return valid.flatMap(({ group, used, reset, at }) => {
    const index = (indices.get(group) ?? 0) + 1;
    indices.set(group, index);
    if ((reset ?? at + 5 * 3600_000) <= now) return [];
    const name = PROVIDER_GROUP_LABELS[group] + (counts.get(group)! > 1 ? '#' + index : '');
    const percent = used + '%' + (now - at >= DEFAULT_STALE_THRESHOLD_MS ? ' (old)' : '');
    const time = reset === null ? '--:--' : new Date(reset).toTimeString().slice(0, 5);
    return [{ name, used, percent, time }];
  });
}

function tone(text: string, used: number, opts: Options): string {
  if (!opts.color || used < 70) return text;
  return (used >= 90 ? '\x1b[31m' : '\x1b[33m') + text + '\x1b[39m';
}

function bar(used: number, width: number, opts: Options): string {
  const filled = Math.round(width * used / 100);
  const blocks = opts.color && (opts.platform ?? process.platform) !== 'win32' && !process.env.MSYSTEM;
  const ink = (blocks ? '█' : '#').repeat(filled);
  const track = (blocks ? '░' : '-').repeat(width - filled);
  if (!opts.color) return ink + track;
  return tone(ink, used, opts) + '\x1b[2m' + track + '\x1b[22m';
}

export function terminalSummary(limits: TerminalLimit[], opts: Options, now = Date.now()): string[] {
  const data = rows(limits, now);
  const columns = opts.columns || 80;
  const names = Math.max(8, ...data.map((r) => r.name.length));
  const numbers = Math.max(4, ...data.map((r) => r.percent.length));
  const width = Math.min(20, columns - names - numbers - 2);
  return data.map(({ name, used, percent }) => {
    if (width < 3) {
      const room = columns - percent.length - 1;
      return room < 1 ? percent.slice(0, columns) : name.slice(0, room) + ' ' + percent;
    }
    return name.padEnd(names) + ' ' + bar(used, width, opts) + ' ' + tone(percent.padStart(4), used, opts);
  });
}

/** The host owns the cursor. Fit a single line, shortening every meter together before dropping any numbers. */
export function terminalStatus(limits: TerminalLimit[], opts: Options, now = Date.now()): string {
  const data = rows(limits, now);
  const columns = opts.columns || 72;
  if (!data.length) return 'Usage.day --'.slice(0, columns);
  const separator = ' | ';
  const plain = data.map(({ name, percent, time }) => name + ' ' + percent + ' @' + time);
  const size = plain.join(separator).length;
  const width = Math.min(14, Math.floor((columns - size) / data.length) - 1);
  if (width >= 3) {
    return data.map(({ name, used, percent, time }) =>
      name + ' ' + bar(used, width, opts) + ' ' + tone(percent, used, opts) + ' @' + time,
    ).join(separator);
  }
  if (size <= columns) return plain.join(separator);
  const compact = data.map(({ name, percent, time }) => name + ' ' + percent + '@' + time);
  if (compact.join(' ').length <= columns) return compact.join(' ');
  const short = data.map(({ name, percent, time }) =>
    (name.startsWith('ChatGPT') ? 'GPT' : name.slice(0, 2)) + (name.includes('#') ? name.slice(name.indexOf('#')) : '') + ' ' + percent + '@' + time,
  );
  if (short.join(' ').length <= columns) return short.join(' ');
  const numbers = data.map(({ name, percent }) => name + ' ' + percent);
  for (let n = Math.min(numbers.length, columns); n > 0; n--) {
    const line = numbers.slice(0, n).join(' ') + (n < numbers.length ? ' +' + (numbers.length - n) : '');
    if (line.length <= columns) return line;
  }
  return ('+' + data.length).slice(0, columns);
}
