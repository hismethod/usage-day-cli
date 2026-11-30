import { z } from 'zod';
import { scanForSensitiveData } from './privacy.js';

export const KNOWN_PROVIDER_IDS = [
  'claude',
  'claude_code',
  'chatgpt',
  'codex',
  'gemini',
  'antigravity',
  'grok',
] as const;

export type KnownProviderId = (typeof KNOWN_PROVIDER_IDS)[number];

export const KnownProviderIdSchema = z.enum(KNOWN_PROVIDER_IDS);

export const ProviderIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, 'providerId must be a lowercase slug');

/**
 * Default provider-group mapping so complementary channels sharing a subscription quota
 * (e.g. `claude` web extension + `claude_code` local CLI, `chatgpt` web + `codex` CLI)
 * merge into a single unified card while preserving per-source breakdowns.
 */
export const DEFAULT_PROVIDER_GROUP_MAP: Readonly<Record<string, string>> = {
  claude: 'claude',
  claude_code: 'claude',
  chatgpt: 'chatgpt',
  codex: 'chatgpt',
  gemini: 'gemini',
  antigravity: 'antigravity',
  grok: 'grok',
};

/** One plain name per merged card. Channel names (Claude Code, Codex, API) stay in `sources[]`. */
export const PROVIDER_GROUP_LABELS: Readonly<Record<string, string>> = {
  claude: 'Claude',
  chatgpt: 'ChatGPT',
  gemini: 'Gemini',
  antigravity: 'Antigravity',
  grok: 'Grok',
};

export function resolveProviderGroup(providerId: string, explicitGroup?: string): string {
  if (explicitGroup && explicitGroup.length > 0) {
    return explicitGroup;
  }
  return DEFAULT_PROVIDER_GROUP_MAP[providerId] ?? providerId;
}

export const SOURCE_TYPES = [
  'cli',
  'extension',
  'api_key',
  'orca_plugin',
  'mobile_webview',
] as const;

export type SourceType = (typeof SOURCE_TYPES)[number];
export const SourceTypeSchema = z.enum(SOURCE_TYPES);

export const COST_BASES = ['billed', 'api_equivalent'] as const;
export type CostBasis = (typeof COST_BASES)[number];
export const CostBasisSchema = z.enum(COST_BASES);

export const WINDOW_STATUSES = ['active', 'reset_elapsed', 'stale'] as const;
export type WindowStatus = (typeof WINDOW_STATUSES)[number];
export const WindowStatusSchema = z.enum(WINDOW_STATUSES);

export const STANDARD_WINDOW_KEYS = [
  'session_5h',
  'weekly_7d',
  'monthly_30d',
  'model_bucket',
] as const;

export type StandardUsageWindowKey = (typeof STANDARD_WINDOW_KEYS)[number];

export const UsageWindowSchema = z
  .object({
    key: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9][a-z0-9_:-]*$/, 'window key must be a safe identifier'),
    label: z.string().min(1).max(64),
    usedPercent: z.number().min(0).max(100),
    resetsAt: z.number().int().nonnegative().nullable(),
  })
  .strict();

export type UsageWindow = z.infer<typeof UsageWindowSchema>;

export const EvaluatedUsageWindowSchema = UsageWindowSchema.extend({
  remainingPercent: z.number().min(0).max(100),
  windowStatus: WindowStatusSchema,
  resetInMs: z.number().int().nonnegative().nullable(),
  resetElapsedMs: z.number().int().nonnegative().nullable(),
}).strict();

export type EvaluatedUsageWindow = z.infer<typeof EvaluatedUsageWindowSchema>;

export const TOKEN_PERIODS = ['today', '7d', '30d'] as const;
export type TokenUsagePeriod = (typeof TOKEN_PERIODS)[number];
export const TokenUsagePeriodSchema = z.enum(TOKEN_PERIODS);

export const TokenUsageSummarySchema = z
  .object({
    period: TokenUsagePeriodSchema,
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    cacheTokens: z.number().int().nonnegative().optional(),
    totalTokens: z.number().int().nonnegative(),
    estimatedCostUsd: z.number().nonnegative().nullable(),
    costBasis: CostBasisSchema.default('api_equivalent'),
  })
  .strict();

export type TokenUsageSummary = z.infer<typeof TokenUsageSummarySchema>;
export type TokenUsageSummaryInput = z.input<typeof TokenUsageSummarySchema>;

export const HourlyTokenBucketSchema = z
  .object({
    hourStartMs: z.number().int().nonnegative(),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    cacheTokens: z.number().int().nonnegative().optional(),
    totalTokens: z.number().int().nonnegative(),
    estimatedCostUsd: z.number().nonnegative().nullable(),
    costBasis: CostBasisSchema.default('api_equivalent'),
  })
  .strict();

export type HourlyTokenBucket = z.infer<typeof HourlyTokenBucketSchema>;

export const PeriodCostBreakdownSchema = z
  .object({
    period: TokenUsagePeriodSchema,
    billedUsd: z.number().nonnegative(),
    apiEquivalentUsd: z.number().nonnegative(),
  })
  .strict();

export type PeriodCostBreakdown = z.infer<typeof PeriodCostBreakdownSchema>;

export const BalanceInfoSchema = z
  .object({
    unit: z.enum(['usd', 'credits']),
    remaining: z.number(),
    limit: z.number().nonnegative().optional(),
  })
  .strict();

export type BalanceInfo = z.infer<typeof BalanceInfoSchema>;

export const TimezoneSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_/+.-]+$/, 'timezone must be a valid IANA identifier');

function addSensitiveDataIssues(value: unknown, ctx: z.RefinementCtx): void {
  const findings = scanForSensitiveData(value);
  for (const finding of findings) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Blocked sensitive data at ${finding.path} (${finding.reason})`,
    });
  }
}

/**
 * One service can be used through several accounts. `accountKey` keeps their limits apart and
 * `accountLabel` is the short alias shown next to the brand name ("개인", "회사"). Neither may
 * hold an email or any other identifier of a person; the PII scanner applies to both.
 */
const AccountFields = {
  accountKey: ProviderIdSchema.optional(),
  accountLabel: z.string().min(1).max(24).optional(),
  /**
   * Other keys this same account was stored under (an earlier build's hash of the same id). The
   * server files their data under `accountKey`, now and for whatever still arrives with them.
   */
  accountAliases: z.array(ProviderIdSchema).max(4).optional(),
};

/** The account a source belongs to when it names none: every row written before multi-account. */
export const DEFAULT_ACCOUNT_KEY = 'default';
/**
 * Tokens that belong to a PC, not to one account: Orca links every Claude account's Claude Code
 * folder to ~/.claude/projects and the logs do not say which account served a request.
 */
export const ALL_ACCOUNTS_KEY = 'all-accounts';
export const ACCOUNT_LABEL_MAX_LENGTH = 24;

/**
 * The account key for an alias, the same on every collector: the CLI and a Chrome profile both told
 * "개인" land on one card, and nothing but the alias is ever sent. ASCII slugs stay readable
 * ("work"); anything else becomes a short FNV-1a hash ("acct-1f3a9c20"), which is not a secret.
 */
export function deriveAccountKey(accountLabel: string): string {
  const label = accountLabel.trim().normalize('NFC');
  const lower = label.toLowerCase();
  if (/^[a-z0-9][a-z0-9_-]{0,31}$/.test(lower)) return lower;
  let hash = 0x811c9dc5;
  for (const ch of label) {
    hash = Math.imul(hash ^ ch.codePointAt(0)!, 0x01000193) >>> 0;
  }
  return `acct-${hash.toString(16).padStart(8, '0')}`;
}

export const ProviderSnapshotSchema = z
  .object({
    providerId: ProviderIdSchema,
    providerGroup: ProviderIdSchema.optional(),
    ...AccountFields,
    displayName: z.string().min(1).max(80),
    sourceType: SourceTypeSchema,
    planLabel: z.string().min(1).max(40).optional(),
    windows: z.array(UsageWindowSchema).max(20),
    tokens: z.array(TokenUsageSummarySchema).max(3).optional(),
    hourlyBuckets: z.array(HourlyTokenBucketSchema).max(768).optional(),
    balance: BalanceInfoSchema.optional(),
    updatedAt: z.number().int().positive(),
  })
  .strict()
  .superRefine((val, ctx) => {
    addSensitiveDataIssues(val, ctx);
    if (val.tokens) {
      const seen = new Set<string>();
      for (const summary of val.tokens) {
        if (seen.has(summary.period)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Duplicate token period: ${summary.period}`,
          });
        }
        seen.add(summary.period);
      }
    }
    if (val.hourlyBuckets) {
      const seenHours = new Set<number>();
      for (const bucket of val.hourlyBuckets) {
        if (seenHours.has(bucket.hourStartMs)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Duplicate hourly bucket: ${bucket.hourStartMs}`,
          });
        }
        seenHours.add(bucket.hourStartMs);
      }
    }
  });

export type ProviderSnapshot = z.infer<typeof ProviderSnapshotSchema>;
export type ProviderSnapshotInput = z.input<typeof ProviderSnapshotSchema>;

export const CollectorStatusSchema = z.enum(['ok', 'partial', 'unavailable', 'error']);
export type CollectorStatus = z.infer<typeof CollectorStatusSchema>;

export const CollectorDiagnosticsSchema = z
  .object({
    filesScanned: z.number().int().nonnegative().optional(),
    recordsParsed: z.number().int().nonnegative().optional(),
    metricsAvailable: z.array(z.string().min(1).max(48)).max(20).optional(),
    metricsMissing: z.array(z.string().min(1).max(48)).max(20).optional(),
  })
  .strict();

export type CollectorDiagnostics = z.infer<typeof CollectorDiagnosticsSchema>;

export const CollectorResultSchema = z
  .object({
    providerId: ProviderIdSchema,
    sourceType: SourceTypeSchema,
    status: CollectorStatusSchema,
    reason: z.string().min(1).max(160).optional(),
    snapshot: ProviderSnapshotSchema.optional(),
    diagnostics: CollectorDiagnosticsSchema.optional(),
  })
  .strict()
  .superRefine(addSensitiveDataIssues);

export type CollectorResult = z.infer<typeof CollectorResultSchema>;

export const IngestPayloadSchema = z
  .object({
    schemaVersion: z.enum(['1.0', '1.1']).default('1.1'),
    deviceId: z
      .string()
      .min(3)
      .max(64)
      .regex(/^[a-zA-Z0-9._-]+$/, 'deviceId must be an opaque identifier'),
    sentAt: z.number().int().positive(),
    timezone: TimezoneSchema.optional(),
    tzOffsetMinutes: z.number().int().min(-720).max(840).optional(),
    todayStartMs: z.number().int().nonnegative().optional(),
    snapshots: z.array(ProviderSnapshotSchema).max(50),
    /**
     * The person connected these accounts just now (a sign-in on the phone), not a background
     * refresh: an account removed from the dashboard earlier is accepted again.
     */
    reconnect: z.literal(true).optional(),
  })
  .strict()
  .superRefine(addSensitiveDataIssues);

export type IngestPayload = z.infer<typeof IngestPayloadSchema>;
export type IngestPayloadInput = z.input<typeof IngestPayloadSchema>;

export const PrimaryWindowViewSchema = z
  .object({
    key: z.string().min(1).max(64),
    label: z.string().min(1).max(64),
    usedPercent: z.number().min(0).max(100),
    remainingPercent: z.number().min(0).max(100),
    resetsAt: z.number().int().nonnegative().nullable(),
    windowStatus: WindowStatusSchema,
    resetInMs: z.number().int().nonnegative().nullable(),
    resetElapsedMs: z.number().int().nonnegative().nullable(),
  })
  .strict();

export type PrimaryWindowView = z.infer<typeof PrimaryWindowViewSchema>;

export const ProviderSourceDetailSchema = z
  .object({
    deviceId: z.string().min(3).max(64),
    /**
     * What the device that sent it is called (item 59): the name its owner gave it, else what it
     * reports (a computer name, or an OS such as `macOS` or `ios`). Only in the owner's own summary
     * when asked for (`deviceNames=1`), never on an embed, public widget or leaderboard.
     */
    deviceName: z.string().min(1).max(80).optional(),
    providerId: ProviderIdSchema,
    displayName: z.string().min(1).max(80),
    sourceType: SourceTypeSchema,
    planLabel: z.string().min(1).max(40).optional(),
    updatedAt: z.number().int().positive(),
    isStale: z.boolean(),
    ageMs: z.number().int().nonnegative(),
    windows: z.array(EvaluatedUsageWindowSchema).max(20),
    tokens: z.array(TokenUsageSummarySchema).max(3).optional(),
    balance: BalanceInfoSchema.optional(),
  })
  .strict();

export type ProviderSourceDetail = z.infer<typeof ProviderSourceDetailSchema>;

export const WidgetProviderViewSchema = z
  .object({
    providerId: ProviderIdSchema,
    providerGroup: ProviderIdSchema,
    ...AccountFields,
    displayName: z.string().min(1).max(80),
    sourceType: SourceTypeSchema,
    planLabel: z.string().min(1).max(40).optional(),
    windows: z.array(EvaluatedUsageWindowSchema).max(20),
    tokens: z.array(TokenUsageSummarySchema).max(3).optional(),
    costBreakdown: z.array(PeriodCostBreakdownSchema).max(3).optional(),
    balance: BalanceInfoSchema.optional(),
    updatedAt: z.number().int().positive(),
    isStale: z.boolean(),
    ageMs: z.number().int().nonnegative(),
    windowStatus: WindowStatusSchema.nullable(),
    primaryWindow: PrimaryWindowViewSchema.nullable(),
    sources: z.array(ProviderSourceDetailSchema).max(50),
  })
  .strict();

export type WidgetProviderView = z.infer<typeof WidgetProviderViewSchema>;

export const DailyHistoryPointSchema = z
  .object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    cacheTokens: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
    billedCostUsd: z.number().nonnegative(),
    apiEquivalentCostUsd: z.number().nonnegative(),
    /** Total tokens per `providerGroup` for that day (drives provider-stacked trend bars). */
    tokensByGroup: z.record(ProviderIdSchema, z.number().int().nonnegative()).optional(),
    /**
     * API-equivalent USD per `providerGroup` (the share card's receipt). Only when asked for
     * (`/v1/summary?costByGroup=1`): the app's strict parser in 1.0.x would refuse an unknown key.
     */
    apiCostByGroup: z.record(ProviderIdSchema, z.number().nonnegative()).optional(),
  })
  .strict();

export type DailyHistoryPoint = z.infer<typeof DailyHistoryPointSchema>;

export const WidgetSummaryResponseSchema = z
  .object({
    schemaVersion: z.literal('1.1').default('1.1'),
    generatedAt: z.number().int().positive(),
    staleThresholdMs: z.number().int().positive(),
    timezone: TimezoneSchema,
    tzOffsetMinutes: z.number().int().min(-720).max(840),
    todayStartMs: z.number().int().nonnegative(),
    totals: z
      .object({
        providerCount: z.number().int().nonnegative(),
        activeCount: z.number().int().nonnegative(),
        staleCount: z.number().int().nonnegative(),
        resetElapsedCount: z.number().int().nonnegative(),
        tokensByPeriod: z.array(TokenUsageSummarySchema).max(3),
        costByPeriod: z.array(PeriodCostBreakdownSchema).max(3),
      })
      .strict(),
    providers: z.array(WidgetProviderViewSchema),
    // 26 weeks for a widget's heatmap (and room for a year); the dashboard asks for 30 days.
    dailyHistory: z.array(DailyHistoryPointSchema).max(371),
  })
  .strict()
  .superRefine(addSensitiveDataIssues);

export type WidgetSummaryResponse = z.infer<typeof WidgetSummaryResponseSchema>;
