import fs from 'node:fs';
import path from 'node:path';
import {
  CollectorResultSchema,
  aggregateHourlyTokenBuckets,
  aggregateModelDays,
  aggregateTokenRecords,
  type CollectorResult,
  type TokenUsageRecord,
} from '@ai-usage-widget/core';
import type { LocalCollectorOptions } from './claude-code.js';
import { asFiniteNonNegativeInt, parseTimestampMs, pathExists, walkFiles } from './fs-utils.js';

const LOOKBACK_DAYS_WITH_BUFFER = 32;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Read-only local collector for Gemini CLI (`~/.gemini/tmp/<projectHash>/chats/*.json`).
 *
 * Newer Gemini CLI versions write per-message numeric `tokens` objects in chat session JSON files.
 * Legacy `~/.gemini/tmp/<projectHash>/logs.json` files contain only user prompt logs without token counts;
 * those are detected without reading message content and cleanly reported as `unavailable`.
 *
 * Privacy guarantee:
 * - Never reads `~/.gemini/oauth_creds.json`, `google_accounts.json`, or prompt text.
 */
export async function collectGeminiLocal(options: LocalCollectorOptions): Promise<CollectorResult> {
  const nowMs = options.nowMs ?? Date.now();
  const geminiTmpDir = path.join(options.homeDir, '.gemini', 'tmp');

  if (!(await pathExists(geminiTmpDir))) {
    return CollectorResultSchema.parse({
      providerId: 'gemini',
      sourceType: 'cli',
      status: 'unavailable',
      reason: 'gemini_cli_tmp_dir_not_found',
      diagnostics: {
        filesScanned: 0,
        recordsParsed: 0,
        metricsAvailable: [],
        metricsMissing: ['tokens', 'subscription_percent', 'resets_at'],
      },
    });
  }

  const minMtimeMs = nowMs - LOOKBACK_DAYS_WITH_BUFFER * DAY_MS;
  const chatFiles = await walkFiles(
    geminiTmpDir,
    (name, fullPath) =>
      name.endsWith('.json') &&
      fullPath.split(path.sep).includes('chats') &&
      name !== 'logs.json',
    { maxDepth: 4, minMtimeMs },
  );

  if (chatFiles.length === 0) {
    const legacyLogs = await walkFiles(geminiTmpDir, (name) => name === 'logs.json', {
      maxDepth: 3,
    });
    return CollectorResultSchema.parse({
      providerId: 'gemini',
      sourceType: 'cli',
      status: 'unavailable',
      reason:
        legacyLogs.length > 0
          ? 'gemini_cli_only_legacy_logs_without_token_metrics'
          : 'gemini_cli_no_chat_session_files',
      diagnostics: {
        filesScanned: legacyLogs.length,
        recordsParsed: 0,
        metricsAvailable: [],
        metricsMissing: ['tokens', 'subscription_percent', 'resets_at'],
      },
    });
  }

  const records: TokenUsageRecord[] = [];
  let latestTimestampMs = 0;

  for (const file of chatFiles) {
    let parsed: unknown;
    try {
      const raw = await fs.promises.readFile(file.fullPath, 'utf8');
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }

    if (!parsed || typeof parsed !== 'object') continue;
    const session = parsed as Record<string, unknown>;
    const messages = Array.isArray(session.messages) ? session.messages : [];

    for (const entry of messages) {
      if (!entry || typeof entry !== 'object') continue;
      const msg = entry as Record<string, unknown>;
      const tokens = msg.tokens as Record<string, unknown> | undefined;
      if (!tokens || typeof tokens !== 'object') continue;

      const inputTokens = asFiniteNonNegativeInt(tokens.input);
      const outputTokens =
        asFiniteNonNegativeInt(tokens.output) +
        asFiniteNonNegativeInt(tokens.thoughts) +
        asFiniteNonNegativeInt(tokens.tool);
      const cacheReadTokens = asFiniteNonNegativeInt(tokens.cached);

      if (inputTokens + outputTokens + cacheReadTokens === 0) continue;

      const timestampMs =
        parseTimestampMs(msg.timestamp) ??
        parseTimestampMs(session.lastUpdated) ??
        Math.round(file.mtimeMs);
      if (timestampMs > latestTimestampMs) {
        latestTimestampMs = timestampMs;
      }

      const model =
        typeof msg.model === 'string' && msg.model.length <= 64
          ? msg.model
          : typeof session.model === 'string' && session.model.length <= 64
            ? session.model
            : 'gemini-2.5-pro';

      records.push({
        timestampMs,
        model,
        inputTokens,
        outputTokens,
        cacheReadTokens,
      });
    }
  }

  if (records.length === 0) {
    return CollectorResultSchema.parse({
      providerId: 'gemini',
      sourceType: 'cli',
      status: 'unavailable',
      reason: 'gemini_cli_no_token_fields_in_chats',
      diagnostics: {
        filesScanned: chatFiles.length,
        recordsParsed: 0,
        metricsAvailable: [],
        metricsMissing: ['tokens', 'subscription_percent', 'resets_at'],
      },
    });
  }

  const tokens = aggregateTokenRecords(records, {
    nowMs,
    costBasis: 'api_equivalent',
    timezone: options.timezone,
    tzOffsetMinutes: options.tzOffsetMinutes,
    todayStartMs: options.todayStartMs,
  });
  const hourlyBuckets = aggregateHourlyTokenBuckets(records, {
    nowMs,
    costBasis: 'api_equivalent',
  });
  const modelDays = aggregateModelDays(records, { nowMs });
  const updatedAt = latestTimestampMs > 0 ? latestTimestampMs : Math.round(chatFiles[0]!.mtimeMs);

  return CollectorResultSchema.parse({
    providerId: 'gemini',
    sourceType: 'cli',
    status: 'ok',
    snapshot: {
      providerId: 'gemini',
      providerGroup: 'gemini',
      displayName: 'Gemini CLI',
      sourceType: 'cli',
      windows: [],
      tokens,
      ...(hourlyBuckets.length > 0 ? { hourlyBuckets } : {}),
      ...(modelDays.length > 0 ? { modelDays } : {}),
      updatedAt,
    },
    diagnostics: {
      filesScanned: chatFiles.length,
      recordsParsed: records.length,
      metricsAvailable: [
        'tokens_today',
        'tokens_7d',
        'tokens_30d',
        'hourly_buckets',
        'api_equivalent_cost_usd',
      ],
      metricsMissing: ['subscription_percent', 'resets_at'],
    },
  });
}
