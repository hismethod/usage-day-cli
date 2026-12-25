import type { LimitsMemo, OffList } from '@ai-usage-widget/collectors-local';

/** While no push gets through, the live sync asks for the list at most this often, not every round. */
export const ASK_OFF_EVERY_MS = 10 * 60_000;

/** What its owner removed, as the server says it (`off`). Not a list of plain service names: nothing is off, so every tool is read as before. */
export const readOff = (value: unknown): OffList =>
  Array.isArray(value) && value.every((v) => typeof v === 'string' && /^[a-z0-9][a-z0-9_-]*(:[a-z0-9][a-z0-9_-]*)?$/.test(v)) ? value : [];

/**
 * Asked once before the first read, by a PC that has no list from this server yet (just connected, or updated
 * from a CLI without one). `undefined`: no list came (offline, an older server), so every tool is read this time.
 * The live sync keeps the answer in `memo` until a push stores one in the sync state.
 */
export async function askOff(deps: { base: string; token: string | undefined; fetchImpl?: typeof fetch; memo?: LimitsMemo; nowMs?: number }): Promise<OffList | undefined> {
  const { memo, nowMs = Date.now() } = deps;
  if (memo?.off && nowMs - memo.off.askedAt < ASK_OFF_EVERY_MS) return memo.off.list;
  const list = (await fetchOff(deps)) ?? memo?.off?.list;
  if (memo) memo.off = { askedAt: nowMs, list };
  return list;
}

async function fetchOff(deps: { base: string; token: string | undefined; fetchImpl?: typeof fetch }): Promise<OffList | undefined> {
  if (!deps.token) return undefined;
  try {
    const res = await (deps.fetchImpl ?? fetch)(`${deps.base}/v1/device/off`, {
      headers: { authorization: `Bearer ${deps.token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    return res.ok ? readOff(((await res.json()) as { off?: unknown } | null)?.off) : undefined;
  } catch {
    return undefined;
  }
}
