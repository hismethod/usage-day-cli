import { providerViewKey } from './aggregation.js';
import { planVerdictTitle } from './plan-check.js';
import type { WidgetProviderView } from './schemas.js';
import type { SourceType } from './vocabulary.js';

/**
 * 소식 한 줄 (item 202): what Usage.day says first, where its owner already is. Three things only,
 * each known nowhere else: why a number stopped, that a weekly limit has reset, and the plan verdict.
 * All of it is pure: the server gathers the facts (server news.ts) and the apps show the line.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

// ───────────────────────── a PC's limit reads, in the collector's words

/** The services whose limits a PC reads itself (collectors-local native-limits.ts). Antigravity has its own word (agy_status). */
export const LIMIT_READ_GROUPS = ['claude', 'chatgpt'] as const;
const READ_WORD = /^[a-z][a-z0-9_]{0,39}$/;

/** A PC's last word about reading each service's limits, and when that word began. */
export type LimitReads = Record<string, { word: string; at: number }>;

/** What a round says in the `x-limit-reads` header of /v1/ingest: `claude=login_expired,chatgpt=ok`. */
export function formatLimitReads(words: Record<string, string>): string {
  return Object.entries(words)
    .filter(([group, word]) => (LIMIT_READ_GROUPS as readonly string[]).includes(group) && READ_WORD.test(word))
    .map(([group, word]) => `${group}=${word}`)
    .join(',');
}

/** The header back into words by service. Anything that is not a known service with a plain word is dropped. */
export function parseLimitReads(header: string | null | undefined): Record<string, string> {
  return Object.fromEntries(
    (header ?? '')
      .slice(0, 200)
      .split(',')
      .map((part) => part.trim().split('='))
      .filter(([group, word, more]) => more === undefined && (LIMIT_READ_GROUPS as readonly string[]).includes(group ?? '') && READ_WORD.test(word ?? '')),
  );
}

/** The stored column (JSON) read back; anything else is nothing. */
export function readLimitReads(json: string | null | undefined): LimitReads {
  try {
    const raw = JSON.parse(json ?? '{}') as Record<string, { word?: unknown; at?: unknown }>;
    return Object.fromEntries(
      Object.entries(raw ?? {}).filter(([, r]) => typeof r?.word === 'string' && READ_WORD.test(r.word) && typeof r.at === 'number'),
    ) as LimitReads;
  } catch {
    return {};
  }
}

/** What is stored with what the PC says now: a word that changed begins at `nowMs`. Null when nothing changed (no write). */
export function mergeLimitReads(stored: LimitReads, said: Record<string, string>, nowMs: number): LimitReads | null {
  const changed = Object.entries(said).filter(([group, word]) => stored[group]?.word !== word);
  if (changed.length === 0) return null;
  return { ...stored, ...Object.fromEntries(changed.map(([group, word]) => [group, { word, at: Math.round(nowMs) }])) };
}

// ───────────────────────── a number that stopped while its tokens keep coming

/** A stop counts once it has lasted this long: a failed read is tried again within 30 minutes (LIVE_LIMITS_MAX_BACKOFF_MS). */
export const STALL_AFTER_MS = 2 * HOUR;
/** "Its tokens keep coming": the PC's own log of that service moved within this. Not used lately is not a stop. */
export const STALL_USED_WITHIN_MS = 6 * HOUR;

export interface LimitCard {
  /** providerViewKey: the service, and the account when the card has one. */
  key: string;
  group: string;
  /** The card's name with its owner's label: `Claude 개인`. */
  name: string;
  /** Its limits are being read (no stop at all). */
  fresh: boolean;
  /** Stopped for STALL_AFTER_MS while its PC is on and sending. */
  stall?: { since: number; sourceType: SourceType };
}

/**
 * The cards a PC reads limits for (itself or through Orca) whose tool is in use now, and which of them
 * stopped: the PC still sends (`deviceQuiet` is false) but no limits come. Needs a summary built with `limitsStopped`.
 */
export function limitCards(providers: ReadonlyArray<Pick<WidgetProviderView, 'providerGroup' | 'accountKey' | 'accountLabel' | 'displayName' | 'sources' | 'limitsStopped'>>, nowMs: number): LimitCard[] {
  const pc = (t: SourceType) => t === 'cli' || t === 'orca_plugin';
  return providers.flatMap((p) => {
    const read = p.sources.some((s) => pc(s.sourceType) && s.windows.length > 0);
    const inUse = p.sources.some((s) => s.sourceType === 'cli' && nowMs - s.updatedAt < STALL_USED_WITHIN_MS);
    if (!read || !inUse) return [];
    const stop = p.limitsStopped;
    const stalled = stop && !stop.deviceQuiet && pc(stop.sourceType) && nowMs - stop.since >= STALL_AFTER_MS;
    return [
      {
        key: providerViewKey(p),
        group: p.providerGroup,
        name: p.accountLabel ? `${p.displayName} ${p.accountLabel}` : p.displayName,
        fresh: !stop,
        ...(stalled ? { stall: { since: stop.since, sourceType: stop.sourceType } } : {}),
      },
    ];
  });
}

/** What this person's PCs last said about reading a service (ingest_tokens.limit_reads, agy_status). */
export interface PcReads {
  limitReads: LimitReads;
  agyStatus?: string | null;
  agyStatusAt?: number | null;
}

/**
 * Why a stopped card stopped, in one word: the newest word of its owner's PCs that is not `ok`;
 * `orca` when the read goes through Orca and no PC said more; `unknown` otherwise (a collector from before the words).
 * A word that began over an hour before the card's last good read is about an earlier stop, or about
 * another way of reading, and a PC that no longer says anything keeps it for weeks: left out.
 */
export function stallWord(card: { group: string; sourceType: SourceType; since: number }, pcs: readonly PcReads[]): string {
  const said = pcs
    .map((pc) => (card.group === 'antigravity' ? (pc.agyStatus ? { word: pc.agyStatus, at: pc.agyStatusAt ?? 0 } : undefined) : pc.limitReads[card.group]))
    .filter((r): r is { word: string; at: number } => !!r && r.word !== 'ok' && r.at >= card.since - HOUR)
    .sort((a, b) => b.at - a.at)[0];
  return said?.word ?? (card.sourceType === 'orca_plugin' ? 'orca' : 'unknown');
}

// ───────────────────────── the line

export type NewsKind = 'stall' | 'stall_over' | 'reset' | 'plan' | 'phone_app';

export interface NewsItem {
  /** The event's own id: an app notifies once per id, and nothing is said twice. */
  id: string;
  /** `quiet`: a weekly reset looked at with nothing to say. Kept so it is not weighed again; never shown. */
  kind: NewsKind | 'quiet';
  /** The card it is about (LimitCard.key), whole: `claude` is not `claude:work`. Empty, as `group` and `name`, when it is about no card (`phone_app`). */
  key: string;
  /** Which sentence of its kind (newsText). */
  variant: string;
  group: string;
  name: string;
  /** When it was first said. */
  at: number;
  percent?: number;
  saveUsd?: number;
  /** A plan verdict that replaced another one. */
  changed?: boolean;
  /** `variant: 'notice'`: the admin's notice whose words it carries (server notices.ts). */
  noticeId?: string;
}

export interface NewsInput {
  nowMs: number;
  /** limitCards, each stopped one with its word (stallWord) and the notice in force for it, when there is one. */
  cards: ReadonlyArray<LimitCard & { word?: string; noticeId?: string }>;
  /** Weekly limits that reset lately: when, and how much of the week before was used. */
  resets: ReadonlyArray<{ key: string; group: string; name: string; at: number; percent: number }>;
  /** Final plan verdicts (four weeks of records). Needed only while openResets is not empty. */
  plans: ReadonlyArray<{ key: string; group: string; name: string; verdict: 'short' | 'spare' | 'fits'; saveUsd?: number }>;
  /** Everything said to this person before (news_log). */
  history: readonly NewsItem[];
  /** Joined before the phone apps were in the stores and never signed in to one: told once that they are out. */
  phoneApp?: boolean;
}

export const NEWS_RULES = {
  /** A reset is news for a day; after that it is said by no one. */
  resetFreshMs: DAY,
  /** A reset, a verdict or the phone app's line stays on the line this long. */
  shownMs: 2 * DAY,
  /** A stop that ended stays on the line this long, and is said only if the stop was said within `overWithinMs`. */
  overShownMs: DAY,
  overWithinMs: 14 * DAY,
  /** One card's stop is said once a day at most, however often its reads flicker. */
  stallAgainMs: DAY,
  /** A reset, a verdict or the phone app's line: one of them per weekly cycle. Resets are 7 days apart and said within a day of each. */
  weeklyGapMs: 6 * DAY,
  /** The same sentence is not said two weeks running. */
  sameTalkMs: 10 * DAY,
} as const;

/** What the PC sees for itself in its own login. Not `http_401`: that is the service's answer, and a change on its side gives it to everyone at once. */
const LOGIN_WORDS = new Set(['login_expired', 'not_signed_in', 'not_signed_in_with_chatgpt', 'signed_out']);

const newest = (items: readonly NewsItem[]) => items.reduce<NewsItem | undefined>((best, h) => (!best || h.at > best.at ? h : best), undefined);
/** The week's one line that is not about a stop. */
const weeklyOf = (history: readonly NewsItem[]) => newest(history.filter((h) => h.kind === 'reset' || h.kind === 'plan' || h.kind === 'phone_app'));
const PHONE_APP_ID = 'phone_app';

/** The resets still to weigh: fresh, not looked at before, and nothing else said in this weekly cycle. */
export function openResets<T extends { key: string; at: number }>(resets: readonly T[], history: readonly NewsItem[], nowMs: number): T[] {
  const weekly = weeklyOf(history);
  if (weekly && nowMs - weekly.at < NEWS_RULES.weeklyGapMs) return [];
  const seen = new Set(history.map((h) => h.id));
  return resets.filter((r) => nowMs - r.at < NEWS_RULES.resetFreshMs && !seen.has(`reset:${r.key}:${r.at}`) && !seen.has(`quiet:${r.key}:${r.at}`));
}

/**
 * The one line to show now, and what to write down (`record`: said for the first time, or weighed and
 * passed over). Rules, in order:
 *  1. A stop is said when it begins and once more when it ends; it stays on the line while it lasts.
 *     Words that blame someone else come only with an admin's notice (`noticeId`); a PC's own cause
 *     (signed out) is said as it is; anything else names no cause.
 *  2. A reset or a verdict only when new, one of them per weekly cycle, and never the same sentence two weeks running.
 *  3. That the phone app is out, once a person, in a week with nothing of 2 to say.
 */
export function pickNews(input: NewsInput): { show: NewsItem | null; record: NewsItem[] } {
  const { nowMs, history } = input;
  const said = new Map(history.map((h) => [h.id, h]));
  const lastStall = (key: string) => newest(history.filter((h) => h.kind === 'stall' && h.key === key));

  const stopped = input.cards.filter((c) => c.stall).sort((a, b) => b.stall!.since - a.stall!.since)[0];
  if (stopped) {
    const id = `stall:${stopped.key}:${stopped.stall!.since}`;
    const before = said.get(id) ?? lastStall(stopped.key);
    if (before && (before.id === id || nowMs - before.at < NEWS_RULES.stallAgainMs)) return { show: before, record: [] };
    const variant = stopped.noticeId ? 'notice' : LOGIN_WORDS.has(stopped.word ?? '') ? 'login' : stopped.word === 'orca' ? 'orca' : 'plain';
    const item: NewsItem = { id, kind: 'stall', key: stopped.key, variant, group: stopped.group, name: stopped.name, at: nowMs, ...(stopped.noticeId ? { noticeId: stopped.noticeId } : {}) };
    return { show: item, record: [item] };
  }

  const over = input.cards
    .filter((c) => c.fresh)
    .flatMap((c) => {
      const stall = lastStall(c.key);
      if (!stall || nowMs - stall.at >= NEWS_RULES.overWithinMs) return [];
      const id = stall.id.replace(/^stall:/, 'stall_over:');
      return [said.get(id) ?? { id, kind: 'stall_over' as const, key: c.key, variant: 'plain', group: c.group, name: c.name, at: nowMs }];
    })
    .filter((item) => nowMs - item.at < NEWS_RULES.overShownMs)
    .sort((a, b) => b.at - a.at)[0];
  if (over) return { show: over, record: said.has(over.id) ? [] : [over] };

  const weekly = weeklyOf(history);
  if (weekly && nowMs - weekly.at < NEWS_RULES.shownMs) return { show: weekly, record: [] };
  const open = openResets(input.resets, history, nowMs);
  const lastTalk = weekly && nowMs - weekly.at < NEWS_RULES.sameTalkMs ? `${weekly.kind}:${weekly.variant}` : null;
  const lastVerdict = (key: string) => newest(history.filter((h) => h.kind === 'plan' && h.key === key));
  const candidates: NewsItem[] = [
    // The verdict first: it comes rarely, and it is about money. Weighed only with a reset.
    ...(open.length > 0 ? input.plans : [])
      .filter((p) => lastVerdict(p.key)?.variant !== p.verdict)
      .map((p) => ({
        id: `plan:${p.key}:${p.verdict}:${Math.floor(nowMs / DAY)}`,
        kind: 'plan' as const,
        key: p.key,
        variant: p.verdict,
        group: p.group,
        name: p.name,
        at: nowMs,
        ...(p.verdict === 'spare' && p.saveUsd ? { saveUsd: p.saveUsd } : {}),
        ...(lastVerdict(p.key) ? { changed: true } : {}),
      })),
    ...open.map((r) => ({ id: `reset:${r.key}:${r.at}`, kind: 'reset' as const, key: r.key, variant: r.percent >= 100 ? 'full' : 'peak', group: r.group, name: r.name, at: nowMs, percent: Math.round(r.percent) })),
  ].filter((c) => `${c.kind}:${c.variant}` !== lastTalk);
  // It can wait for a week with nothing timely; once said it takes that week's place like the others.
  if (candidates.length === 0 && input.phoneApp && !said.has(PHONE_APP_ID) && !(weekly && nowMs - weekly.at < NEWS_RULES.weeklyGapMs)) {
    candidates.push({ id: PHONE_APP_ID, kind: 'phone_app', key: '', variant: 'plain', group: '', name: '', at: nowMs });
  }
  const pick = candidates[0];
  if (pick) return { show: pick, record: [pick] };
  return { show: null, record: open.map((r) => ({ id: `quiet:${r.key}:${r.at}`, kind: 'quiet' as const, key: r.key, variant: 'same_talk', group: r.group, name: r.name, at: nowMs })) };
}

// ───────────────────────── the words

/** What a person signs in to again on the PC, by service. */
const SIGN_IN_TOOL: Record<string, string> = { claude: 'Claude Code', chatgpt: 'Codex', antigravity: 'Antigravity' };
const usd = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;

/**
 * The line's sentence, by the term table (docs/copy/plan-and-team-ko-en.md). Weekly limits `리셋`, never `초기화` (that is
 * Codex's reset credit) and never `소진` (that is a time a limit would run out at this pace); plans are
 * `지금 요금제`, never by name. No sentence repeats a number the card shows now. A `notice` stop says
 * the admin's own words (`notice`), the only sentence that names someone else's change.
 */
export function newsText(item: NewsItem, lang: 'ko' | 'en', notice?: { short: Record<'ko' | 'en', string>; todo?: Record<'ko' | 'en', string> | undefined }): string {
  const ko = lang === 'ko';
  const n = item.name;
  switch (item.kind) {
    case 'stall': {
      if (item.variant === 'notice' && notice) return `${notice.short[lang]}.${notice.todo ? ` ${notice.todo[lang]}` : ''}`;
      const head = ko ? `${n} 한도를 읽지 못하고 있어요.` : `Can’t read your ${n} limits right now.`;
      const tool = SIGN_IN_TOOL[item.group];
      if (item.variant === 'login' && tool) return ko ? `${head} PC에서 ${tool}에 다시 로그인하면 돌아와요.` : `${head} Sign in to ${tool} again on your computer to bring them back.`;
      if (item.variant === 'orca') return ko ? `${head} Orca에 이 계정의 사용량이 보이는지 확인해 주세요.` : `${head} Check that Orca shows this account’s usage.`;
      return ko ? `${head} 토큰은 계속 세고 있어요.` : `${head} Tokens are still being counted.`;
    }
    case 'stall_over':
      return ko ? `${n} 한도를 다시 읽고 있어요.` : `Your ${n} limits are updating again.`;
    case 'reset': {
      const head = ko ? `${n} 주간 한도가 리셋됐어요.` : `Your ${n} weekly limit has reset.`;
      if (item.variant === 'full') return ko ? `${head} 지난주 한도는 리셋 전에 다 썼어요.` : `${head} You had used it all before this reset.`;
      return ko ? `${head} 지난 7일 동안 ${item.percent}%를 썼어요.` : `${head} You used ${item.percent}% of it over the last 7 days.`;
    }
    case 'plan': {
      const head = item.changed
        ? ko
          ? `${n} 구독 점검 결과가 바뀌었어요.`
          : `Your ${n} plan check has changed.`
        : ko
          ? `${n} 4주 기록을 봤어요.`
          : `Four weeks of ${n} data are in.`;
      const verdict = planVerdictTitle(item.variant as 'short' | 'spare' | 'fits', false, lang);
      const save = item.saveUsd ? (ko ? ` 한 단계 내리면 월 ${usd(item.saveUsd)} 덜 내요.` : ` One plan down saves ${usd(item.saveUsd)}/mo.`) : '';
      return `${head} ${verdict}.${save}`;
    }
    case 'phone_app':
      return ko
        ? '휴대폰 앱이 App Store와 Google Play에 나왔어요. 홈 화면 위젯으로도 한도를 볼 수 있어요.'
        : 'The phone app is now on the App Store and Google Play. Your limits show in a Home Screen widget, too.';
    default:
      return '';
  }
}
