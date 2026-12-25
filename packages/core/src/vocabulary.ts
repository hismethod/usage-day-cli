/**
 * The providers, sources, periods and account keys every package speaks of, as plain values. The zod
 * schemas (schemas.ts) are built from these and re-export them.
 */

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

export const COST_BASES = ['billed', 'api_equivalent'] as const;
export type CostBasis = (typeof COST_BASES)[number];

export const WINDOW_STATUSES = ['active', 'reset_elapsed', 'stale'] as const;
export type WindowStatus = (typeof WINDOW_STATUSES)[number];

export const STANDARD_WINDOW_KEYS = [
  'session_5h',
  'weekly_7d',
  'monthly_30d',
  'model_bucket',
] as const;

export type StandardUsageWindowKey = (typeof STANDARD_WINDOW_KEYS)[number];

export const TOKEN_PERIODS = ['today', '7d', '30d'] as const;
export type TokenUsagePeriod = (typeof TOKEN_PERIODS)[number];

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

/** A model id as the logs give it (`claude-opus-4-5`, `gpt-5.1-codex`, `openai/gpt-4o`, `llama3:8b`). */
export const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,63}$/;
/** The model of a record whose log named none (#252; Antigravity used to stand `gemini-4` in for it). */
export const UNKNOWN_MODEL = 'unknown';
/** The models past a day's busiest MAX_MODELS_PER_DAY - 1, as one. */
export const OTHER_MODELS = 'other';
export const MAX_MODELS_PER_DAY = 12;

/**
 * How a PC's last read of Antigravity's limits through agy went (#257): sent with its question to the
 * server, shown on the web. `not_found` (no agy: Antigravity's app alone) and `signed_out` come with
 * what to do (web AgySetup); `too_old` stays quiet.
 */
export const AGY_STATUSES = ['ok', 'signed_out', 'keychain_locked', 'cannot_check', 'held', 'failed', 'not_found', 'too_old'] as const;
export type AgyStatus = (typeof AGY_STATUSES)[number];
