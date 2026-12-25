import os from 'node:os';
import path from 'node:path';
import { HISTORY_PROVIDERS, aggregateModelDays, historyWindow, type HistoryPayload, type TokenUsageRecord } from '@ai-usage-widget/core';
import { antigravityHeldSteps, antigravityLogFiles, readAntigravityFiles, type Transcript } from './antigravity.js';
import { claudeLogFiles, readClaudeFiles, type LocalCollectorOptions } from './claude-code.js';
import { codexLogFiles, readCodexFiles } from './codex.js';
import { isOff, type OffList } from './off.js';
import { readFailures, type DiscoveredFile, type MonthSlice } from './fs-utils.js';

export type HistoryMonth = Pick<HistoryPayload, 'month' | 'providers'>;
type HistoryProvider = (typeof HISTORY_PROVIDERS)[number];

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/**
 * The history backfill's read (`collect --history`, once per PC): this PC's UTC days before the ones its
 * sync sends by the hour (core historyWindow), back 13 months, as each tool's model days (the server adds
 * them up to the day). A UTC month at a time, newest first, each handed to `send` before the next is read, so no
 * more than a month of records is ever held: every tool keeps only that month's, and notes each log's
 * first record, so an older month opens a log again only when it holds some. Every Claude Code, Codex
 * (compressed sessions too) and Antigravity log written since then is read; nothing is remembered or written.
 * An Antigravity step counts only by a time of its own, once (its newest copy), and not at all when a
 * sync may send it, now or later (antigravity.ts antigravityHeldSteps: a copy with no time or a future
 * one): the step names it takes to know (conversation folder and step number) stay on this PC, a few
 * tens of bytes each for every step of the 13 months.
 * `incomplete`: tools whose logs or folders could not all be read this time. Their months that could not
 * be read whole are not sent (all of them, when the logs could not even be listed), so a later run sends
 * them: the server keeps a day only once.
 * shortcut: one log is held whole while it is read (a Claude message's or Codex response's chunks are weighed together), so a single log much larger than a month of the others raises the peak by its size; read such a log a month at a time if one ever shows up.
 */
export async function readHistory(
  options: Omit<LocalCollectorOptions, 'liveLimits' | 'logins'> & { platform?: NodeJS.Platform; off?: OffList },
  send: (month: HistoryMonth) => Promise<void>,
): Promise<{ since: string; before: string; months: number; filesScanned: number; incomplete: HistoryProvider[] }> {
  const nowMs = options.nowMs ?? Date.now();
  const { since, before } = historyWindow(nowMs);
  const sinceMs = Date.parse(since);
  const beforeMs = Date.parse(before);
  const local = { ...options, env: options.env ?? (path.resolve(options.homeDir) === path.resolve(os.homedir()) ? process.env : {}) };
  const incomplete = new Set<HistoryProvider>();
  // What `read` gives, or undefined when it met a log or folder it could not read: that tool is incomplete.
  const readsAll = async <T>(providerId: HistoryProvider, read: () => Promise<T>): Promise<T | undefined> => {
    const failedBefore = readFailures();
    const value = await read();
    if (readFailures() === failedBefore) return value;
    incomplete.add(providerId);
    return undefined;
  };
  // A tool whose service was removed has no files here: none of its logs or folders is opened.
  const files = async <T>(providerId: HistoryProvider, list: () => Promise<T[]>) => (isOff(options.off, providerId) ? [] : readsAll(providerId, list));
  const steps = new Set<string>();
  // A log written before `since` holds nothing newer: logs are appended to (a compressed one is written later still).
  const tools: Record<HistoryProvider, { files: DiscoveredFile[] | undefined; read: (files: never[], slice: MonthSlice) => Promise<TokenUsageRecord[]> }> = {
    claude_code: { files: await files('claude_code', async () => (await claudeLogFiles(local, sinceMs)) ?? []), read: async (files, slice) => (await readClaudeFiles(files, slice)).records },
    codex: { files: await files('codex', () => codexLogFiles(local, sinceMs)), read: async (files, slice) => (await readCodexFiles(files, slice)).records },
    antigravity: {
      files: await files('antigravity', async () => {
        const files = await antigravityLogFiles(local, sinceMs);
        for (const key of await antigravityHeldSteps(files, local.homeDir, nowMs)) steps.add(key);
        return files;
      }),
      read: (files: Transcript[], slice) => readAntigravityFiles(files, slice),
    },
  };
  // Each log's first record once it was read (Infinity: none); unread, it may hold any month up to its last write.
  const firstMs = new Map<string, number>();
  let months = 0;
  for (let month = new Date(beforeMs - 1).toISOString().slice(0, 7); month >= since.slice(0, 7); month = shiftMonth(month, -1)) {
    const fromMs = Math.max(Date.parse(`${month}-01`), sinceMs);
    const toMs = Math.min(Date.parse(`${shiftMonth(month, 1)}-01`), beforeMs);
    const slice: MonthSlice = { fromMs, toMs, firstMs, steps };
    const providers: HistoryMonth['providers'] = [];
    for (const providerId of HISTORY_PROVIDERS) {
      const tool = tools[providerId];
      if (!tool.files) continue; // a log it could not list may hold any month
      // A day of slack for a log's write time against its records' clock, and an hour past the month: a
      // Claude message's copy just after it may be the one that counts (claude-code.ts readClaudeFiles).
      const files = tool.files.filter((f) => f.mtimeMs + DAY_MS >= fromMs && (firstMs.get(f.fullPath) ?? -Infinity) < toMs + HOUR_MS);
      if (files.length === 0) continue;
      const records = await readsAll(providerId, () => tool.read(files as never[], slice));
      if (!records) continue; // and its logs stay unread for older months, which read them again
      for (const f of files) if (!firstMs.has(f.fullPath)) firstMs.set(f.fullPath, Infinity);
      const modelDays = aggregateModelDays(records, { nowMs: toMs - 1, maxDays: 32 });
      if (modelDays.length > 0) providers.push({ providerId, modelDays });
    }
    if (providers.length === 0) continue;
    await send({ month, providers });
    months += 1;
  }
  const filesScanned = Object.values(tools).reduce((n, t) => n + (t.files?.length ?? 0), 0);
  return { since, before, months, filesScanned, incomplete: [...incomplete] };
}

function shiftMonth(month: string, by: number): string {
  const d = new Date(`${month}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + by);
  return d.toISOString().slice(0, 7);
}
