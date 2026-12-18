import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export interface DiscoveredFile {
  fullPath: string;
  mtimeMs: number;
  size: number;
}

export interface WalkFilesOptions {
  maxDepth?: number;
  minMtimeMs?: number;
}

/**
 * Where a command-line tool may be on macOS and Linux besides PATH, which is only
 * /usr/bin:/bin:/usr/sbin:/sbin under launchd: its installer's ~/.local/bin, Homebrew (Apple silicon,
 * Intel), an npm global prefix. codex looks here on both; agy on macOS only (Linux keeps ~/.local/bin).
 */
export const unixToolDirs = (homeDir: string): string[] => [path.join(homeDir, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', path.join(homeDir, '.npm-global', 'bin')];

/** Where desktop apps (Electron's appData: Orca, VS Code-family editors) keep their data. */
export function appDataDir(homeDir: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'darwin'
    ? path.join(homeDir, 'Library', 'Application Support')
    : platform === 'win32'
      ? path.join(homeDir, 'AppData', 'Roaming')
      : path.join(homeDir, '.config');
}

/** Whether this Node can read `.zst` logs (zstd came in Node 22.15 and 23.8; the apps carry 24.16). */
export const readsZstd = typeof zlib.createZstdDecompress === 'function';

/**
 * The history backfill reads a UTC month at a time (history.ts), so it never holds more than a month of
 * records: a reader keeps only those in [fromMs, toMs) and notes each file's earliest record, so an
 * older month opens the file again only when it holds some.
 */
export interface MonthSlice {
  fromMs: number;
  toMs: number;
  firstMs: Map<string, number>;
  /** Antigravity steps a sync may send (antigravity.ts antigravityHeldSteps), then those counted in a newer month: no other copy counts. */
  steps: Set<string>;
}

/** Whether a record at `tsMs` of `file` is in the month being read (always, outside the history backfill). */
export function inSlice(slice: MonthSlice | undefined, file: string, tsMs: number): boolean {
  if (!slice) return true;
  if (tsMs < (slice.firstMs.get(file) ?? Infinity)) slice.firstMs.set(file, tsMs);
  return tsMs >= slice.fromMs && tsMs < slice.toMs;
}

let failedReads = 0;
/**
 * Logs and folders that could not be read, and compressed logs this Node cannot open: the history
 * backfill tries them again later. Not those removed meanwhile, nor a damaged log, which reads the same.
 */
export const readFailures = (): number => failedReads;
export const failedRead = (err: unknown): void => {
  const e = err as NodeJS.ErrnoException | null;
  if (e === null || (e.syscall !== undefined && e.code !== 'ENOENT' && e.code !== 'ENOTDIR')) failedReads += 1;
};

/** Whether a folder or file is there to read; one that is there but may not be opened counts as a failed read. */
export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.promises.access(targetPath, fs.constants.R_OK);
    return true;
  } catch (err) {
    failedRead(err);
    return false;
  }
}

export async function walkFiles(
  rootDir: string,
  predicate: (fileName: string, fullPath: string) => boolean,
  options: WalkFilesOptions = {},
): Promise<DiscoveredFile[]> {
  const maxDepth = options.maxDepth ?? 6;
  const results: DiscoveredFile[] = [];

  async function visit(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (err) {
      failedRead(err);
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(fullPath, depth + 1);
      } else if (entry.isFile() && predicate(entry.name, fullPath)) {
        try {
          const stat = await fs.promises.stat(fullPath);
          if (options.minMtimeMs !== undefined && stat.mtimeMs < options.minMtimeMs) {
            continue;
          }
          results.push({
            fullPath,
            mtimeMs: stat.mtimeMs,
            size: stat.size,
          });
        } catch (err) {
          failedRead(err); // transient or unreadable
        }
      }
    }
  }

  await visit(rootDir, 0);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

interface ReadLog {
  ino: number;
  /** Bytes read up to and including the last newline; the unfinished line after it is read again. */
  end: number;
  lines: Array<[unknown, number]>;
  /** The file's size and write time when last read (`logsChangedSince`). */
  size: number;
  mtimeMs: number;
}

/** null: every read starts from the top (one-shot runs). A Map: the live sync's memory of each log. */
let readLogs: Map<string, ReadLog> | null = null;
const readAt = new Map<string, number>();

/**
 * The live sync reads the same logs every round: from now on each log read with `keep` is
 * remembered (only what `keep` returned, not the line) with how far it was read, and the next
 * read parses only the bytes added since. A log that was replaced (another inode) or got shorter
 * (truncated) is read again from the top.
 */
export function readLogsIncrementally(): void {
  readLogs ??= new Map();
}

/**
 * Whether a log written to since `activeSinceMs` has another size or file now than when last read.
 * Windows sends no folder event while a tool holds its log open and appends to it (NTFS updates the
 * folder entry when the file is closed), so the live sync asks this every few seconds there.
 */
export async function logsChangedSince(activeSinceMs: number): Promise<boolean> {
  for (const [file, log] of readLogs ?? []) {
    if (log.mtimeMs < activeSinceMs) continue;
    const stat = await fs.promises.stat(file).catch(() => null);
    if (!stat || stat.ino !== log.ino || stat.size !== log.size) return true;
  }
  return false;
}

/** Drops the memory of logs not read since `sinceMs`: old enough to fall out of the 30 days. */
export function forgetLogsNotReadSince(sinceMs: number): void {
  for (const [file, at] of readAt) {
    if (at >= sinceMs) continue;
    readAt.delete(file);
    readLogs?.delete(file);
  }
}

async function endsWithNewline(handle: fs.promises.FileHandle, end: number): Promise<boolean> {
  const byte = Buffer.alloc(1);
  const { bytesRead } = await handle.read(byte, 0, 1, end - 1);
  return bytesRead === 1 && byte[0] === 10;
}

/**
 * Every JSON object line of a `.jsonl` log, keyed by its byte offset (unique within the file).
 * - `needle`: only lines holding these bytes are decoded and parsed. Claude Code's logs run to
 *   gigabytes of prompts and tool output, and the first sync waits on them (3x faster on 3 GB).
 * - `keep`: what of a line the caller needs (undefined skips it). With it, a live sync
 *   (`readLogsIncrementally`) keeps just that in memory and reads only what was appended.
 * - A `.zst` log (Codex compresses cold sessions) is read through zstd, keyed by offsets in the
 *   decompressed bytes. Nothing is appended to one: a live sync reads it again only once it changed.
 *   One that does not decompress (cut short) gives the lines before the damage and is not remembered.
 */
export async function forEachJsonLine<T = Record<string, unknown>>(
  filePath: string,
  onRecord: (record: T, lineKey: number) => void,
  options: { needle?: string; keep?: (record: Record<string, unknown>) => T | undefined } = {},
): Promise<void> {
  const zst = filePath.endsWith('.zst');
  if (zst && !readsZstd) {
    failedRead(null);
    return;
  }
  const keep = options.keep ?? ((record: Record<string, unknown>) => record as T);
  const pattern = options.needle ? Buffer.from(options.needle) : null;
  const memory = options.keep ? readLogs : null;
  let log = memory?.get(filePath);
  if (memory) {
    readAt.set(filePath, Date.now());
    const stat = await fs.promises.stat(filePath).catch(() => null);
    if (!stat) return;
    // Replaced or truncated (or a compressed log that changed at all): start over.
    if (log && (log.ino !== stat.ino || stat.size < log.end || (zst && stat.size !== log.end))) log = undefined;
    if (log && stat.size === log.end) {
      Object.assign(log, { size: stat.size, mtimeMs: stat.mtimeMs });
      for (const [record, key] of log.lines) onRecord(record as T, key);
      return; // nothing added
    }
    log ??= { ino: stat.ino, end: 0, lines: [], size: 0, mtimeMs: 0 };
    Object.assign(log, { size: stat.size, mtimeMs: stat.mtimeMs });
    memory.set(filePath, log);
  }
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(filePath, 'r');
  } catch (err) {
    failedRead(err); // removed since it was listed: not a failure
    return;
  }
  try {
    if (log && log.end > 0 && !zst && !(await endsWithNewline(handle, log.end))) {
      log.end = 0; // rewritten in place, not appended to: start over
      log.lines = [];
    }
    if (log) for (const [record, key] of log.lines) onRecord(record as T, key);

    const take = (line: string, key: number, complete: boolean) => {
      if (line[0] !== '{') return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return; // truncated or malformed
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      const kept = keep(parsed as Record<string, unknown>);
      if (kept === undefined) return;
      // A line still being written is passed on but read again next time, never remembered.
      if (log && complete) log.lines.push([kept, key]);
      onRecord(kept, key);
    };
    const scan = (buf: Buffer, base: number, complete: boolean) => {
      if (!pattern) {
        for (let start = 0; start < buf.length; ) {
          const nl = buf.indexOf(10, start);
          const end = nl === -1 ? buf.length : nl;
          take(buf.toString('utf8', start, end).trim(), base + start, complete);
          start = end + 1;
        }
        return;
      }
      let pos = 0;
      while ((pos = buf.indexOf(pattern, pos)) !== -1) {
        const start = buf.lastIndexOf(10, pos) + 1;
        const nl = buf.indexOf(10, pos);
        const end = nl === -1 ? buf.length : nl;
        take(buf.toString('utf8', start, end).trim(), base + start, complete);
        pos = end + 1;
      }
    };

    // Only whole lines are scanned; the tail after a chunk's last newline waits for the next chunk.
    let pending: Buffer[] = [];
    let base = log?.end ?? 0;
    const file = handle.createReadStream({ start: base, highWaterMark: 1 << 20, autoClose: false });
    let source: AsyncIterable<Buffer> = file;
    if (zst) {
      const unzip = zlib.createZstdDecompress();
      file.on('error', (err) => unzip.destroy(err)).pipe(unzip);
      source = unzip;
    }
    try {
      for await (const chunk of source) {
        const nl = chunk.lastIndexOf(10);
        if (nl === -1) {
          pending.push(chunk);
          continue;
        }
        const head = pending.length > 0 ? Buffer.concat([...pending, chunk.subarray(0, nl)]) : chunk.subarray(0, nl);
        scan(head, base, true);
        base += head.length + 1;
        pending = [chunk.subarray(nl + 1)];
      }
    } catch (err) {
      if (!zst) throw err;
      failedRead(err); // a damaged one (zstd's own error) is no failed read: it reads the same next time
      file.destroy();
      memory?.delete(filePath);
      return;
    }
    // A compressed log is whole: its size is what tells a later read whether it changed.
    if (log) log.end = zst ? log.size : base;
    const rest = Buffer.concat(pending);
    if (rest.length > 0) scan(rest, base, zst);
  } finally {
    await handle.close();
  }
}

export function parseTimestampMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value <= 0) return null;
    return value < 1_000_000_000_000 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === 'string' && value.length >= 10) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function asFiniteNonNegativeInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.round(value);
}
