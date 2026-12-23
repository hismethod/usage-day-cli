/**
 * Codex limit reset credits (#246): the PC that is signed in to a Codex account reads how many it has,
 * and spends one when its owner confirms on the web or in the app. The phone and the web never hold
 * the Codex login, so the use is carried to that PC: the screen makes one id for one confirmation, the
 * server keeps it as the request's key, and the PC hands the same id to Codex as the idempotency key.
 * A repeated tap, a retried request or a redelivery therefore asks Codex for the same one use.
 */
import { quotaWindow, readQuota, type QuotaBasis } from './aggregation.js';
import { projectedFullAt, type ForecastPoint } from './limit-forecast.js';
import type { ServiceNotice, WidgetProviderView } from './schemas.js';

/** Only Codex (the `chatgpt` card) has reset credits a PC can read and use (Claude's are on claude.ai only). */
export const RESET_CREDIT_GROUP = 'chatgpt';

/** Where Claude's limit resets are seen and used: there is no API for them (Orca has none either, 2026-12-04). */
export const CLAUDE_USAGE_URL = 'https://claude.ai/settings/usage';

/** A request no PC took within this is not sent later: its PC is off (the screen says so). */
export const RESET_DELIVER_MS = 10 * 60_000;
/** A request a PC took and never answered: the screen stops waiting after this and says it got no answer. */
export const RESET_ANSWER_MS = 5 * 60_000;
/** A taken request still gets its answer (or its idempotent retry) for this long; no new one for the account meanwhile. */
export const RESET_REDELIVER_MS = 24 * 3600_000;
/**
 * A taken request the server no longer hands out (past RESET_REDELIVER_MS, its PC removed, its account
 * deleted) is closed as `unconfirmed` this long after, never sooner: a PC that took it last may still be
 * asking Codex (RESET_FRESH_MS to start, 30 s for Codex to answer), and a new request must not be spent beside it.
 */
export const RESET_SETTLE_MS = 5 * 60_000;
/**
 * A PC asks Codex to spend a request only this soon after it asked the server for it, timed on clocks
 * that keep running while it sleeps; later (the lid was shut), it waits for the server to hand it out again.
 * 2 min + Codex's 30 s < RESET_SETTLE_MS: no request is spent once the server may have closed it and taken a new one.
 */
export const RESET_FRESH_MS = 2 * 60_000;
/** How long a result stays on the card after it came. */
export const RESET_RESULT_SHOWN_MS = 10 * 60_000;
/** Counts read longer ago than this say when they were read. */
export const RESET_CREDITS_STALE_MS = 30 * 60_000;

/**
 * What a use came to. The first four are Codex's own answers; `expired` is `no_credit` for a credit
 * the person saw with an expiry already past; `account_changed` means the PC is signed in to another
 * account now and nothing was spent; `failed` means Codex could not be asked or did not say.
 */
export const RESET_OUTCOMES = ['reset', 'nothing_to_reset', 'no_credit', 'already_redeemed', 'expired', 'account_changed', 'failed'] as const;
export type ResetOutcome = (typeof RESET_OUTCOMES)[number];

/**
 * A request's place: waiting for its PC, taken by it, answered, never taken in time (`undelivered`, set
 * when the next one is asked for), or taken and never answered (`unconfirmed`: whether it was spent is
 * for the next count to tell). One account has at most one `pending` or `sent` at a time.
 */
export type ResetRequestStatus = 'pending' | 'sent' | 'done' | 'undelivered' | 'unconfirmed';

/** Whether a request is still on its way: waiting within the delivery time, or taken and not answered. */
export function resetRequestLive(req: { status: ResetRequestStatus; createdAt: number }, nowMs: number): boolean {
  return req.status === 'sent' || (req.status === 'pending' && nowMs - req.createdAt < RESET_DELIVER_MS);
}

/**
 * One available credit as Codex lists it: when it lapses (null: it does not) and what it resets, in
 * Codex's own title (English, e.g. "Full reset (Weekly + 5 hr)") and its kind.
 */
export interface ResetCreditItem {
  expiresAt: number | null;
  title: string | null;
  /** Codex's line about it (e.g. that it was a free grant): not what it resets, so only a hover shows it. */
  description?: string | null;
  /** `codex`: Codex's usage limits (`codexRateLimits`); any other kind Codex names is `unknown`. */
  type: 'codex' | 'unknown';
}

/** One Codex account's reset credits, as its PC read them (also the `resetCredits[]` of an ingest). */
export interface ResetCreditReport {
  providerGroup: typeof RESET_CREDIT_GROUP;
  accountKey: string;
  available: number;
  /** The soonest expiry among the available ones (ms), null when Codex gave none. */
  expiresAt: number | null;
  checkedAt: number;
  /**
   * Which person of that account read them (a hash of the ChatGPT user id): a Team workspace is one
   * account for everyone in it, so the PC also checks the person before spending one.
   */
  userKey?: string;
  /**
   * The available ones one by one, when Codex lists them. Codex may cap the list, so it can be shorter
   * than `available`. A PC from before it sends none: the screens show the count and `expiresAt` as before.
   */
  list?: ResetCreditItem[];
}

/** What `GET /v1/reset-credits` says per account. */
export interface ResetCreditEntry extends ResetCreditReport {
  /** What the PC that reads them is called (its owner's name for it, else its own). */
  pcName: string | null;
  /** Shown on the account's card while it holds (`resetSuggestion`); closing it is `POST /v1/reset-credits/prompts`. */
  suggestion: ResetSuggestion | null;
  request: {
    id: string;
    status: ResetRequestStatus;
    outcome: ResetOutcome | null;
    createdAt: number;
    sentAt: number | null;
    doneAt: number | null;
  } | null;
}

/** What a screen shows under the count: nothing, the wait, or how the last use ended. */
export type ResetPhase =
  | { kind: 'idle' }
  | { kind: 'waiting' }
  | { kind: 'applying' }
  | { kind: 'result'; result: ResetOutcome | 'undelivered' | 'no_answer' | 'unconfirmed' };

/** What a credit resets, for a screen to word: Codex's full reset, its limits in general, or Codex's own title as given. */
export type ResetCreditScope = { kind: 'weekly_and_5h' } | { kind: 'codex' } | { kind: 'title'; text: string };

/** The title Codex gives its reset credits (2026-12-04, both roads): the weekly and 5-hour limits together. */
const FULL_RESET_TITLE = /^full reset \(weekly \+ 5 ?hrs?\)$/i;

export function resetCreditScope(item: ResetCreditItem): ResetCreditScope | null {
  const title = item.title?.trim();
  if (title && FULL_RESET_TITLE.test(title)) return { kind: 'weekly_and_5h' };
  // A title Codex words otherwise is shown as Codex wrote it: guessing at its scope could say the wrong limit.
  if (title) return { kind: 'title', text: title };
  return item.type === 'codex' ? { kind: 'codex' } : null;
}

export interface ResetCreditView {
  count: number;
  expiresAt: number | null;
  /**
   * Each available credit, soonest to lapse first (no expiry last), when the PC listed them; null otherwise.
   * `soon`: it lapses within RESET_SUGGEST.expiringWithinMs.
   */
  list: Array<{ expiresAt: number | null; scope: ResetCreditScope | null; soon: boolean; description: string | null }> | null;
  /** How many of `count` the list leaves out (Codex caps it): nothing is known of those. */
  unlisted: number;
  /** What every one of them resets, when the list has them all and they agree: said once, and in the confirmation. */
  scope: ResetCreditScope | null;
  /** When the count was read, if long enough ago to say so. */
  staleSince: number | null;
  phase: ResetPhase;
  /** The use button is there and can be pressed. */
  canUse: boolean;
}

/**
 * The card's and the sheet's reading of one entry. A request still on its way keeps the button off;
 * a result shows for a while; a request no PC took in time reads as 전하지 못했어요 and frees the button.
 */
export function resetCreditView(entry: ResetCreditEntry, nowMs: number): ResetCreditView {
  const req = entry.request;
  let phase: ResetPhase = { kind: 'idle' };
  let busy = false;
  if (req?.status === 'done' && req.outcome) {
    if (nowMs - (req.doneAt ?? req.createdAt) < RESET_RESULT_SHOWN_MS) phase = { kind: 'result', result: req.outcome };
  } else if (req?.status === 'pending' || req?.status === 'undelivered') {
    if (resetRequestLive(req, nowMs)) [phase, busy] = [{ kind: 'waiting' }, true];
    else if (nowMs - req.createdAt < RESET_DELIVER_MS + RESET_RESULT_SHOWN_MS) phase = { kind: 'result', result: 'undelivered' };
  } else if (req?.status === 'sent') {
    // Taken but unanswered: the PC may yet answer (the same use, never a second), so no new one meanwhile.
    busy = nowMs - (req.sentAt ?? req.createdAt) < RESET_REDELIVER_MS;
    phase = nowMs - (req.sentAt ?? req.createdAt) < RESET_ANSWER_MS ? { kind: 'applying' } : { kind: 'result', result: 'no_answer' };
  } else if (req?.status === 'unconfirmed') {
    if (nowMs - (req.doneAt ?? req.createdAt) < RESET_RESULT_SHOWN_MS) phase = { kind: 'result', result: 'unconfirmed' };
  }
  const last = (at: number | null) => at ?? Number.MAX_SAFE_INTEGER;
  const list =
    // An empty list says nothing about any credit: shown like no list, not as 나머지 N개 under no rows.
    entry.available > 0 && entry.list?.length
      ? [...entry.list]
          .sort((a, b) => last(a.expiresAt) - last(b.expiresAt))
          .slice(0, entry.available)
          .map((item) => ({
            expiresAt: item.expiresAt,
            scope: resetCreditScope(item),
            soon: item.expiresAt !== null && item.expiresAt - nowMs < RESET_SUGGEST.expiringWithinMs,
            description: item.description ?? null,
          }))
      : null;
  const unlisted = list ? entry.available - list.length : 0;
  const first = list?.[0]?.scope ?? null;
  const shared = list && unlisted === 0 && first && list.every((row) => JSON.stringify(row.scope) === JSON.stringify(first)) ? first : null;
  return {
    count: entry.available,
    expiresAt: entry.expiresAt,
    list,
    unlisted,
    scope: shared,
    staleSince: nowMs - entry.checkedAt > RESET_CREDITS_STALE_MS ? entry.checkedAt : null,
    phase,
    canUse: entry.available > 0 && !busy,
  };
}

/** The limits Codex's full reset refills (its title says "Weekly + 5 hr"). */
const FULL_RESET_LIMITS = ['session_5h', 'weekly_7d'];

/**
 * How many credits refill what a card shows (`basis`: its one limit; `both`: the detailed card's two
 * columns), for the card's line (option A). Only credits whose scope is known to cover it and have not
 * lapsed, from a count read recently: a scope not known, or an old count, stays in the sheet only.
 */
export function resetCreditsOnCard(
  entry: ResetCreditEntry,
  card: Pick<WidgetProviderView, 'windows' | 'providerGroup' | 'planLabel'>,
  basis: QuotaBasis | 'both',
  nowMs: number,
): number {
  const view = resetCreditView(entry, nowMs);
  if (view.staleSince !== null || !view.list) return 0;
  const shown = (basis === 'both' ? (['session', 'week'] as const) : [basis]).flatMap((b) => {
    const reading = readQuota(card, b);
    if (reading.kind === 'window') return [reading.win.key];
    if (reading.kind === 'not_started') return [b === 'session' ? 'session_5h' : 'weekly_7d'];
    // A plan without the 5 hours shows its week on the card's line instead (#288).
    const week = b === 'session' ? quotaWindow(card, 'week') : null;
    return week ? [week.key] : [];
  });
  const refilled = shown.some((key) => FULL_RESET_LIMITS.includes(key));
  return view.list.filter((row) => refilled && row.scope?.kind === 'weekly_and_5h' && (row.expiresAt === null || row.expiresAt > nowMs)).length;
}

// ---------------------------------------------------------------- when a card suggests one

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * A card suggests a credit only when it is worth spending (#246, the admin: 써야 할 때만, 남발 금지).
 * The pace is the lock-screen card's (#243): the same line (`projectedFullAt`) and the same three
 * times, so the two never disagree about "runs out soon". Why each value: the issue's comment.
 */
export const RESET_SUGGEST = {
  /** Runs out within this at its pace (server live-activity LIVE_SHOW_WITHIN_MS). */
  fullWithinMs: 50 * MINUTE,
  /** Once shown it stays while that is within this (LIVE_HIDE_AFTER_MS): one reading does not flicker it. */
  keepWithinMs: 75 * MINUTE,
  /** In use: the limit rose this recently (LIVE_STOP_MS); a full one is in the way whether or not. */
  risingWithinMs: 20 * MINUTE,
  /**
   * Waiting would cost at least this share of the limit's window: an hour of a 5-hour limit, 34 hours
   * of a week. Credits come about once a month and lapse in 30 days; a shorter wait is cheaper than one.
   */
  blockedShare: 0.2,
  /** A credit about to lapse is said once, this long before (only when Codex says when). */
  expiringWithinMs: 72 * HOUR,
  /** After the person closes one (or uses a credit), the account suggests nothing for this long: 닫기 looks closed (#310). */
  quietAfterCloseMs: HOUR,
} as const;

const WINDOW_MS: Record<string, number> = { session_5h: 5 * HOUR, weekly_7d: 7 * 24 * HOUR, monthly_30d: 30 * 24 * HOUR };

/**
 * The limits a credit restores, by plan (OpenAI, "How resets work in Codex"): Go its month, Pro its
 * week, the others their 5 hours and week. A 5-hour limit of a Pro account is never a reason.
 */
export function restoredWindows(planLabel?: string): string[] {
  const plan = (planLabel ?? '').toLowerCase();
  if (plan === 'go') return ['monthly_30d'];
  if (plan === 'pro') return ['weekly_7d'];
  return ['session_5h', 'weekly_7d'];
}

/** One limit of the account as the server last stored it (alert_state): its newest reading, last rise and pace basis. */
export interface ResetLimitState {
  key: string;
  usedPercent: number;
  resetsAt: number | null;
  /** When the reading last changed. */
  lastRiseAt: number;
  basis: ForecastPoint | null;
}

export type ResetSuggestion =
  | { kind: 'pace'; cycle: string; windowKey: string; fullAt: number; resetsAt: number }
  | { kind: 'full'; cycle: string; windowKey: string; resetsAt: number }
  | { kind: 'expiring'; cycle: string; expiresAt: number };

/** Which suggestion a cycle is: one per limit per reset, one per lapsing credit. */
const cycleOf = (key: string, at: number) => `${key}:${Math.round(at / (10 * MINUTE))}`;

/** A lapsing credit's cycle (not a limit's): pushed aside by a limit's suggestion, it is not closed (#310). */
export const isLapseCycle = (cycle: string) => cycle.startsWith('expiry:');

/**
 * The one suggestion a card may show for an account now, or none. `shownCycle`: the one already on
 * screen (it stays a little longer than it takes to appear). The server shows each cycle once and
 * never again after it is closed, used or no longer due. `closedCycles`: those, skipped, so a limit's
 * closed suggestion still lets a lapsing credit be said (#310: each reason once, a lapse included).
 */
export function resetSuggestion(input: {
  available: number;
  expiresAt: number | null;
  checkedAt: number;
  planLabel?: string;
  limits: readonly ResetLimitState[];
  shownCycle: string | null;
  closedCycles?: readonly string[];
  nowMs: number;
}): ResetSuggestion | null {
  const { nowMs: now } = input;
  const S = RESET_SUGGEST;
  // No credit, or counts so old the PC that would spend one may be off.
  if (input.available <= 0 || now - input.checkedAt > RESET_CREDITS_STALE_MS) return null;
  let best: { s: ResetSuggestion; blocked: number } | null = null;
  for (const lim of input.limits) {
    const windowMs = WINDOW_MS[lim.key];
    if (!windowMs || !restoredWindows(input.planLabel).includes(lim.key) || lim.resetsAt === null || lim.resetsAt <= now) continue;
    const cycle = cycleOf(lim.key, lim.resetsAt);
    if (input.closedCycles?.includes(cycle)) continue;
    let s: ResetSuggestion | null = null;
    let blocked = 0;
    if (lim.usedPercent >= 100) {
      blocked = lim.resetsAt - now;
      s = { kind: 'full', cycle, windowKey: lim.key, resetsAt: lim.resetsAt };
    } else if (lim.basis && now - lim.lastRiseAt <= S.risingWithinMs) {
      const fullAt = projectedFullAt(lim.basis, { usedPercent: lim.usedPercent, resetsAt: lim.resetsAt, at: lim.lastRiseAt });
      const within = input.shownCycle === cycle ? S.keepWithinMs : S.fullWithinMs;
      if (fullAt !== null && fullAt - now <= within) {
        blocked = lim.resetsAt - Math.max(fullAt, now);
        s = { kind: 'pace', cycle, windowKey: lim.key, fullAt: Math.round(fullAt), resetsAt: lim.resetsAt };
      }
    }
    if (s && blocked >= S.blockedShare * windowMs && (!best || blocked > best.blocked)) best = { s, blocked };
  }
  if (best) return best.s;
  const exp = input.expiresAt;
  if (exp === null || exp <= now || exp - now > S.expiringWithinMs) return null;
  const cycle = cycleOf('expiry', exp);
  return input.closedCycles?.includes(cycle) ? null : { kind: 'expiring', cycle, expiresAt: exp };
}

/** A confirmation's id: one per 사용하기 press, reused for every retry of that press. */
export function isResetRequestId(id: unknown): id is string {
  return typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

/** The `action` of a notice that is a Claude limit reset offer (server notices.ts `CLAUDE_OFFERS`). */
export const CLAUDE_OFFER_ACTION = 'claude-usage';

/**
 * The limit reset offer an account's sheet shows: until it ends, unless closed (`closed`: here, before
 * the server has heard). Its card (`onCard`) says it only once it is about to lapse, as a Codex credit's
 * does: an offer months away would stand under the numbers all that time.
 */
export function claudeOffer(view: Pick<WidgetProviderView, 'notice'>, nowMs: number, closed: readonly string[], onCard = false): ServiceNotice | null {
  const offer = view.notice;
  if (offer?.action !== CLAUDE_OFFER_ACTION || !offer.until || closed.includes(offer.id)) return null;
  const left = offer.until - nowMs;
  return left > 0 && (!onCard || left <= RESET_SUGGEST.expiringWithinMs) ? offer : null;
}
