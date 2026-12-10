/**
 * How a reset reads: the moment it happens (`오늘 오후 3:00`, default since 1.0.1, the owner's choice)
 * or the time left (`3시간 18분`). The app's and the web's 보기 setting; each widget can pick its own
 * in the OS widget settings.
 */
export type ResetStyle = 'in' | 'at';

export const DEFAULT_RESET_STYLE: ResetStyle = 'at';

/** Only a picked `in` is the time left: anything else, an older save without the field included, is the default. */
export const parseResetStyle = (v: unknown): ResetStyle => (v === 'in' ? 'in' : 'at');

/**
 * A reset time as the screens tell it apart: to the minute (they never show seconds, and two reads of
 * one reset differ by milliseconds), and to the quarter hour for a window at 0%, whose reset some
 * services move with every read (now + 5 hours) until it starts. A reading that differs from the last
 * one only below this carries nothing new: the PC does not send it and the server does not store it.
 */
export const resetMark = (w: { usedPercent: number; resetsAt: number | null }): number | null =>
  w.resetsAt === null ? null : Math.round(w.resetsAt / (w.usedPercent === 0 ? 900_000 : 60_000));

const KO_WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];
const EN_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const EN_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * A reset moment in the device's time zone, in two parts a layout can keep or drop: `day` is
 * `오늘` / `내일` / `12월 1일(월)` (`Today` / `Tomorrow` / `Mon, Dec 1`), `time` is `오후 3:00` (`3:00 PM`).
 * Minutes, never seconds. `days` counts calendar days; `soon` is under 24 hours away, when a bare
 * time cannot be misread (it is the next such time). Same rule as Swift `Format.resetAt` and Kotlin `resetAt`.
 */
export function resetAtParts(at: number, now: number, lang: 'ko' | 'en'): { day: string; time: string; days: number; soon: boolean } {
  const d = new Date(at);
  const today = new Date(now);
  const midnight = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  // Rounded: a day across a daylight-saving change is 23 or 25 hours long.
  const days = Math.round((midnight(d) - midnight(today)) / 86_400_000);
  const soon = at - now < 86_400_000;
  const h = d.getHours();
  const mm = String(d.getMinutes()).padStart(2, '0');
  const h12 = h % 12 === 0 ? 12 : h % 12;
  if (lang === 'ko') {
    const day = days === 0 ? '오늘' : days === 1 ? '내일' : `${d.getMonth() + 1}월 ${d.getDate()}일(${KO_WEEKDAYS[d.getDay()]})`;
    return { day, time: `${h < 12 ? '오전' : '오후'} ${h12}:${mm}`, days, soon };
  }
  const day = days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : `${EN_WEEKDAYS[d.getDay()]}, ${EN_MONTHS[d.getMonth()]} ${d.getDate()}`;
  return { day, time: `${h12}:${mm} ${h < 12 ? 'AM' : 'PM'}`, days, soon };
}

/** Date and time, for a cell of fixed width: `오늘 오후 3:00`, `12월 1일(월) 오후 3:00` / `Today 3:00 PM`, `Mon, Dec 1, 3:00 PM`. */
export function formatResetAt(at: number, now: number, lang: 'ko' | 'en'): string {
  const p = resetAtParts(at, now, lang);
  return lang === 'en' && p.days > 1 ? `${p.day}, ${p.time}` : `${p.day} ${p.time}`;
}

/**
 * When something lapses, to the minute as the bars' resets read (`오늘 오후 3:40`, `내일 오전 7:40`,
 * `12월 13일(토) 오전 7:40`), English mid-sentence (`today 3:40 PM`, `Sat, Dec 13, 7:40 AM`): a date alone
 * reads as the whole of that day, which a credit lapsing at 7:40 is not.
 */
export function expiryMoment(at: number, now: number, lang: 'ko' | 'en'): string {
  const p = resetAtParts(at, now, lang);
  return lang === 'en' && (p.days === 0 || p.days === 1) ? `${p.day.toLowerCase()} ${p.time}` : formatResetAt(at, now, lang);
}

/** The sentence, for a wide line: `오늘 오후 3:00 리셋` / `Resets today 3:00 PM`, `Resets Tue, Dec 1, 3:00 PM`. */
export function resetAtSentence(at: number, now: number, lang: 'ko' | 'en'): string {
  const p = resetAtParts(at, now, lang);
  if (lang === 'ko') return `${p.day} ${p.time} 리셋`;
  return p.days > 1 ? `Resets ${p.day}, ${p.time}` : `Resets ${p.day.toLowerCase()} ${p.time}`;
}

/**
 * An alert's body (item 105): within a day the time (`오후 9:00에 리셋돼요` / `Resets at 9:00 PM`),
 * further the date (`12월 4일(금)에 리셋돼요` / `Resets Fri, Dec 4`), as the server's usage push has it
 * (packages/server/src/push.ts `resetLine`), here in this device's time.
 */
export function resetBody(at: number, now: number, lang: 'ko' | 'en'): string {
  const p = resetAtParts(at, now, lang);
  const d = new Date(at);
  if (lang === 'ko') return `${p.soon ? p.time : `${d.getMonth() + 1}월 ${d.getDate()}일(${KO_WEEKDAYS[d.getDay()]})`}에 리셋돼요`;
  return p.soon ? `Resets at ${p.time}` : `Resets ${EN_WEEKDAYS[d.getDay()]}, ${EN_MONTHS[d.getMonth()]} ${d.getDate()}`;
}

/**
 * A past moment nothing has changed since (#257): the time today (`오후 3:20` / `3:20 PM`), else the
 * date (`11월 30일` / `Nov 30`), or with weekday and time when `withTime` (`11월 30일(월) 오후 7:59`).
 */
export function formatSince(at: number, now: number, lang: 'ko' | 'en', withTime = false): string {
  const p = resetAtParts(at, now, lang);
  if (p.days === 0) return p.time;
  if (withTime) return lang === 'en' ? `${p.day}, ${p.time}` : `${p.day} ${p.time}`;
  const d = new Date(at);
  // A no-break space: a wrapping line never leaves the day alone (`Nov` / `30`).
  return lang === 'ko' ? `${d.getMonth() + 1}월\u00a0${d.getDate()}일` : `${EN_MONTHS[d.getMonth()]}\u00a0${d.getDate()}`;
}

/** A moment's clock alone (`7:40`), for under an hour away where 오전/오후 cannot be misread: a card's runout (#337). */
export function clockText(at: number): string {
  const d = new Date(at);
  return `${d.getHours() % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * The short forms for a narrow place, longest first, to take the first that fits: under 24 hours
 * the time alone (`오후 3:00`, `오전 12:30` past midnight); further, the date with the time, then the
 * date alone (`12월 1일(화)`): a far reset always keeps its date.
 */
export function resetAtShort(at: number, now: number, lang: 'ko' | 'en'): string[] {
  const p = resetAtParts(at, now, lang);
  return p.soon ? [p.time] : [formatResetAt(at, now, lang), p.day];
}

const EN_WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * A stretch of time as a card says it (item 170): `40분`, `2시간 47분`, from 10 hours the hours alone
 * (`18시간`), where minutes are more than anyone uses; `40m`, `2h 47m`, `18h`. Minutes up: a reset is never said early.
 */
export function cardDuration(ms: number, lang: 'ko' | 'en'): string {
  const m = Math.max(1, Math.ceil(ms / 60_000));
  const [mu, hu] = lang === 'ko' ? ['분', '시간'] : ['m', 'h'];
  if (m < 60) return `${m}${mu}`;
  // Up, never early; a day's last hour stays `23시간` so it never reads `24시간` beside the next minute's `내일`.
  if (m >= 600) return `${Math.min(23, Math.ceil(m / 60))}${hu}`;
  return m % 60 === 0 ? `${m / 60}${hu}` : `${Math.floor(m / 60)}${hu} ${m % 60}${mu}`;
}

/**
 * When a limit refills on the app's and the web's cards (item 170), as a person counts it rather than a
 * moment to subtract from now: under a day the time left (`2시간 47분 뒤 리셋`), further the day (`내일 리셋`,
 * `일요일 리셋`, the same weekday a week on `다음 주 일요일 리셋`, a month's `12월 24일 리셋`), with its clock
 * when `exact`, for a used-up limit where when it can be used again is the question (`일요일 오전 9:00 리셋`).
 * The cards redraw every 30 seconds, so the time left never goes stale. The widgets, redrawn when the OS
 * lets them, keep `resetAtParts` (and Swift `Format.resetAt`, Kotlin `resetAt`); the detail sheets keep the moment.
 */
export function cardReset(at: number, now: number, lang: 'ko' | 'en', exact = false): string {
  const p = resetAtParts(at, now, lang);
  if (p.soon) return lang === 'ko' ? `${cardDuration(at - now, lang)} 뒤 리셋` : `Resets in ${cardDuration(at - now, lang)}`;
  const d = new Date(at);
  if (lang === 'ko') {
    const name = `${KO_WEEKDAYS[d.getDay()]}요일`;
    const day = p.days === 1 ? '내일' : p.days < 7 ? name : p.days === 7 ? `다음 주 ${name}` : `${d.getMonth() + 1}월 ${d.getDate()}일`;
    return `${exact ? `${day} ${p.time}` : day} 리셋`;
  }
  const name = EN_WEEKDAY_NAMES[d.getDay()]!;
  const day = p.days === 1 ? 'tomorrow' : p.days < 7 ? name : p.days === 7 ? `${name} next week` : `${EN_MONTHS[d.getMonth()]} ${d.getDate()}`;
  return `Resets ${exact ? `${day} at ${p.time}` : day}`;
}

/** How far off a forecast runout is, as the cards say it (#337, item 170): to the ten minutes it is told to, at least 10 (`40분`, `1시간 10분`). */
export const runoutIn = (at: number, now: number, lang: 'ko' | 'en'): string =>
  cardDuration(Math.max(10, Math.round((at - now) / 600_000) * 10) * 60_000, lang);
