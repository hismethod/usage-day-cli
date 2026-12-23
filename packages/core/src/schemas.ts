import { z } from 'zod';
import { scanForSensitiveData } from './privacy.js';
import { KNOWN_PROVIDER_IDS, SOURCE_TYPES, COST_BASES, WINDOW_STATUSES, TOKEN_PERIODS, MODEL_NAME, MAX_MODELS_PER_DAY } from './vocabulary.js';

// The plain values the schemas are built from live without zod, so code that needs only them (the
// web's public pages) does not carry the schemas.
export * from './vocabulary.js';

export const KnownProviderIdSchema = z.enum(KNOWN_PROVIDER_IDS);

export const ProviderIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, 'providerId must be a lowercase slug');

export const SourceTypeSchema = z.enum(SOURCE_TYPES);

export const CostBasisSchema = z.enum(COST_BASES);

export const WindowStatusSchema = z.enum(WINDOW_STATUSES);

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

/**
 * A model's tokens on one UTC day (#252), sent beside the hourly buckets once an hour. `unknown`: the
 * log named no model; `other`: the models past the busiest few of a day, together.
 */
export const ModelDayTokensSchema = z
  .object({
    day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    model: z.string().regex(MODEL_NAME, 'model must be a plain model id'),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    cacheTokens: z.number().int().nonnegative().optional(),
    totalTokens: z.number().int().nonnegative(),
    estimatedCostUsd: z.number().nonnegative().nullable(),
  })
  .strict();

export type ModelDayTokens = z.infer<typeof ModelDayTokensSchema>;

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
    /**
     * At most MAX_MODELS_PER_DAY models a UTC day (core aggregateModelDays): its 31 days touch 32 UTC
     * dates, 33 with a minute of clock ahead past midnight. A collector that sent more would fail.
     */
    modelDays: z.array(ModelDayTokensSchema).max(33 * MAX_MODELS_PER_DAY).optional(),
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
    const seenModelDays = new Set<string>();
    for (const row of val.modelDays ?? []) {
      const id = `${row.day} ${row.model}`;
      if (seenModelDays.has(id)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate model day: ${id}` });
      seenModelDays.add(id);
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

/** A Codex account's reset credits as its PC read them (core reset-credit.ts). Numbers and a hash only. */
export const ResetCreditItemSchema = z
  .object({
    expiresAt: z.number().int().positive().nullable(),
    // Codex's display title for it (English), e.g. "Full reset (Weekly + 5 hr)": what it resets.
    title: z.string().min(1).max(80).nullable(),
    description: z.string().min(1).max(160).nullable().optional(),
    type: z.enum(['codex', 'unknown']),
  })
  .strict();

export const ResetCreditReportSchema = z
  .object({
    providerGroup: z.literal('chatgpt'),
    accountKey: ProviderIdSchema,
    available: z.number().int().min(0).max(1000),
    expiresAt: z.number().int().positive().nullable(),
    checkedAt: z.number().int().positive(),
    // A hash (core deriveAccountKey of `chatgpt-user:<id>`), never the id itself.
    userKey: z.string().regex(/^acct-[0-9a-f]{8}$/, 'userKey must be a hash').optional(),
    list: z.array(ResetCreditItemSchema).max(50).optional(),
  })
  .strict();

const DeviceIdSchema = z
  .string()
  .min(3)
  .max(64)
  .regex(/^[a-zA-Z0-9._-]+$/, 'deviceId must be an opaque identifier');

export const IngestPayloadSchema = z
  .object({
    schemaVersion: z.enum(['1.0', '1.1']).default('1.1'),
    deviceId: DeviceIdSchema,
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
    /** From a PC whose owner has `reset-credit` on: the reset credits of the Codex account it is signed in to. */
    resetCredits: z.array(ResetCreditReportSchema).max(10).optional(),
  })
  .strict()
  .superRefine(addSensitiveDataIssues);

export type IngestPayload = z.infer<typeof IngestPayloadSchema>;
export type IngestPayloadInput = z.input<typeof IngestPayloadSchema>;

/** The tools whose days before a PC's sync window it sends once (the history backfill): its own logs. */
export const HISTORY_PROVIDERS = ['claude_code', 'codex', 'antigravity'] as const;

/** A model's tokens (each count) on one day, at most: a month of them added up stays a safe integer. */
export const HISTORY_MAX_TOKENS = 1e12;
/** The largest history request the server reads (POST /v1/ingest/history): three tools' fullest month is about 300 KB. */
export const HISTORY_MAX_BYTES = 512 * 1024;

/**
 * One UTC month of a PC's older days (POST /v1/ingest/history): each tool's model days (core
 * aggregateModelDays), which the server adds up to the day. `done` on the last request: the PC sent everything it has.
 */
export const HistoryPayloadSchema = z
  .object({
    deviceId: DeviceIdSchema,
    month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
    providers: z
      .array(z.object({ providerId: z.enum(HISTORY_PROVIDERS), modelDays: z.array(ModelDayTokensSchema).max(31 * MAX_MODELS_PER_DAY) }).strict())
      .max(HISTORY_PROVIDERS.length),
    done: z.literal(true).optional(),
    /** With `done`: the tools this run read days of that found no card (each month's answer `waiting`), so it is asked again once one has. */
    waiting: z.array(z.enum(HISTORY_PROVIDERS)).max(HISTORY_PROVIDERS.length).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    addSensitiveDataIssues(val, ctx);
    const issue = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    const tools = new Set<string>();
    for (const p of val.providers) {
      if (tools.has(p.providerId)) issue(`Duplicate provider: ${p.providerId}`);
      tools.add(p.providerId);
      const seen = new Set<string>();
      const perDay = new Map<string, number>();
      for (const m of p.modelDays) {
        // A real UTC date: 2026-09-99 matches the pattern but is no day, and 2026-02-30 reads as 3/2.
        const at = Date.parse(`${m.day}T00:00:00Z`);
        if (!m.day.startsWith(`${val.month}-`) || !Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== m.day) {
          issue(`Day outside ${val.month}: ${m.day}`);
          continue;
        }
        if (seen.has(`${m.day} ${m.model}`)) issue(`Duplicate model day: ${m.day} ${m.model}`);
        seen.add(`${m.day} ${m.model}`);
        perDay.set(m.day, (perDay.get(m.day) ?? 0) + 1);
        if (perDay.get(m.day) === MAX_MODELS_PER_DAY + 1) issue(`More than ${MAX_MODELS_PER_DAY} models on ${m.day}`);
        const counts = [m.inputTokens, m.outputTokens, m.cacheTokens ?? 0, m.totalTokens];
        if (counts.some((n) => n > HISTORY_MAX_TOKENS) || (m.estimatedCostUsd ?? 0) > HISTORY_MAX_TOKENS) issue(`Too many tokens on ${m.day}`);
        else if (m.totalTokens !== m.inputTokens + m.outputTokens + (m.cacheTokens ?? 0)) issue(`Totals do not add up on ${m.day}`);
      }
    }
  });

export type HistoryPayload = z.infer<typeof HistoryPayloadSchema>;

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

/**
 * Words in both languages the screens can show: a server-written notice comes in both, the screen
 * picks. Each string stays within the summary's 200-character guard (privacy.ts); a longer text is sentences.
 */
const BothLanguagesSchema = z.object({ ko: z.string().min(1).max(200), en: z.string().min(1).max(200) });
const SentencesSchema = z.object({ ko: z.array(z.string().min(1).max(200)).min(1).max(6), en: z.array(z.string().min(1).max(200)).min(1).max(6) });

/**
 * A change outside Usage.day that a service's limits depend on (#257: Orca and Google's Antigravity
 * terms), written in the server's code and sent with the cards of that service, so a new one needs a
 * server deploy only. Not strict, here and in `limitsStopped`: keys a later server adds are dropped by
 * an older app instead of refusing the whole summary.
 */
export const ServiceNoticeSchema = z.object({
  id: z.string().min(1).max(80),
  /** One line under a card whose limits this change stopped. */
  short: BothLanguagesSchema,
  title: BothLanguagesSchema,
  /** Sentences, shown as one paragraph. */
  body: SentencesSchema,
  /** What the person can do about it. */
  todo: BothLanguagesSchema.optional(),
  /** Where it is written: the change itself, the terms. */
  links: z.array(z.object({ label: BothLanguagesSchema, url: z.string().url().max(300) })).max(6),
  /** A control the screens know (`CLAUDE_OFFER_ACTION`); one they do not know is left out. */
  action: z.string().min(1).max(40).optional(),
  /** An offer's end (epoch ms): a screen holding an older summary stops showing it then too. */
  until: z.number().int().positive().optional(),
  /** This person closed it: its box stays closed; the card's line about the stop and what to do stay. */
  dismissed: z.boolean().optional(),
});

export type ServiceNotice = z.infer<typeof ServiceNoticeSchema>;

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
    /**
     * The card's limits stopped coming (#257): its newest limit reading is past the stale line. Only
     * when asked (`/v1/summary?limitsStopped=1`): the app's strict parser in 1.1.x refuses an unknown key.
     */
    limitsStopped: z
      .object({
        /** When that last reading was taken: nothing newer since. */
        since: z.number().int().positive(),
        /** What sent it (Orca, the PC, the browser extension, the phone). */
        sourceType: SourceTypeSchema,
        /** The device that sent it has sent nothing at all since (off, asleep, disconnected), rather than this source alone stopping. */
        deviceQuiet: z.boolean(),
        /** The `notice` on this card is why: an outside change, not the person's connection. */
        noticeId: z.string().min(1).max(80).optional(),
        /** Antigravity only: whether its owner turned on reading its limits from agy on their PC (#257). */
        directRead: z.enum(['off', 'on']).optional(),
      })
      .optional(),
    /** A change outside Usage.day this service's limits depend on (`ServiceNoticeSchema`). Only when asked (`notices=1`). */
    notice: ServiceNoticeSchema.optional(),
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
    // Only when the phone requests the compact widget history alongside its usual summary.
    history26w: z.array(z.number().int().nonnegative()).length(182).optional(),
    // Only when the phone asks for its own (`diary=1`, diary.ts). Not strict: a key it gains later is dropped here.
    diary: z
      .object({ at: z.number().int().positive(), offset: z.number().int(), id: z.string().regex(/^[EZ]\d{1,2}$/).optional(), n: z.number().int().nonnegative().optional() })
      .optional(),
  })
  .strict()
  .superRefine(addSensitiveDataIssues);

export type WidgetSummaryResponse = z.infer<typeof WidgetSummaryResponseSchema>;
