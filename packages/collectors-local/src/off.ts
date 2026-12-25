import { DEFAULT_ACCOUNT_KEY, resolveProviderGroup, type ProviderSnapshot } from '@ai-usage-widget/core';

/**
 * What its owner removed on the dashboard, as the server tells this PC: `chatgpt` when no ChatGPT account
 * is left (neither its logs nor its sign-in are opened), `chatgpt:acct-1` for one removed beside another
 * that stays (this PC reads ChatGPT and sends nothing of that one).
 */
export type OffList = readonly string[];

/** Whether a tool's or limit source's whole service is off. */
export const isOff = (off: OffList | undefined, providerId: string) => Boolean(off?.includes(resolveProviderGroup(providerId)));

/** What may still be sent. A log several services share (OpenCode, Cline, Orca) loses only the removed one's part. */
export function withoutOff<T extends Pick<ProviderSnapshot, 'providerId' | 'providerGroup' | 'accountKey' | 'accountAliases'>>(items: T[], off: OffList | undefined): T[] {
  if (!off?.length) return items;
  return items.filter((s) => {
    const group = resolveProviderGroup(s.providerId, s.providerGroup);
    return !off.includes(group) && ![s.accountKey ?? DEFAULT_ACCOUNT_KEY, ...(s.accountAliases ?? [])].some((key) => off.includes(`${group}:${key}`));
  });
}
