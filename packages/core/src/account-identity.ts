import { deriveAccountKey } from './schemas.js';

/**
 * One real account, one key, whichever way its numbers arrive: the phone's sign-in, the PC's own
 * login, Orca, the browser. The key is a short hash of the service's own id for that account, so
 * the id itself never leaves the device. docs/account-identity.md has the whole rule.
 */
export type AccountService = 'claude' | 'chatgpt' | 'google';

/**
 * What each service's id is called inside the hash. Changing one splits every account of that
 * service in two (2026-11-28: the phone hashed `chatgpt-acct:`, the PC `chatgpt-account:`).
 */
export const ACCOUNT_ID_PREFIX: Readonly<Record<AccountService, string>> = {
  /** Claude organisation uuid (claude.ai, Claude Code, Orca). */
  claude: 'claude-org',
  /** ChatGPT account (workspace) id, the `ChatGPT-Account-Id` header (chatgpt.com, Codex, Orca). */
  chatgpt: 'chatgpt-account',
  /** Google account subject (Antigravity through Orca). */
  google: 'google',
};

/** Prefixes earlier builds hashed, kept only to recognise the keys they left behind. */
const LEGACY_ID_PREFIXES: Readonly<Partial<Record<AccountService, readonly string[]>>> = {
  // The phone app up to build 4 (1.0.0).
  chatgpt: ['chatgpt-acct'],
};

/** The card key of the account the service calls `id`. */
export function accountKeyFor(service: AccountService, id: string): string {
  return deriveAccountKey(`${ACCOUNT_ID_PREFIX[service]}:${id}`);
}

/**
 * Other keys the same account may already be stored under. A collector that knows the id sends
 * them as `accountAliases`, and the server files those keys' data, now and later, under the key.
 */
export function legacyAccountKeys(service: AccountService, id: string): string[] {
  return (LEGACY_ID_PREFIXES[service] ?? []).map((prefix) => deriveAccountKey(`${prefix}:${id}`));
}

/** `accountKey` and `accountAliases` for a snapshot of the account the service calls `id`. */
export function accountIdentity(service: AccountService, id: string): { accountKey: string; accountAliases?: string[] } {
  const accountKey = accountKeyFor(service, id);
  const aliases = legacyAccountKeys(service, id).filter((k) => k !== accountKey);
  return aliases.length > 0 ? { accountKey, accountAliases: aliases } : { accountKey };
}
