/**
 * 의견 보내기 (#345): one sheet, the same on the web and in the phone app. A signed-in person writes
 * what got in the way or what they want; the admin reads it in /admin/feedback and answers by mail.
 * The words, the limits and where it was opened from live here so the web, the app and the server agree.
 */

/** The longest note, in characters. */
export const FEEDBACK_MAX = 1000;
/** Notes one person can send in 24 hours. */
export const FEEDBACK_PER_DAY = 5;
/** Where people without a sign-in write instead, and where replies come from. */
export const FEEDBACK_MAIL = 'hello@usage.day';

/**
 * Where the sheet was opened: always there (`settings` in the app, `menu` on the web, `support` the
 * /support page) or at a place people get stuck (`connect` the PC connect screen, `account` an account's
 * detail sheet, with its provider).
 */
export const FEEDBACK_PLACES = ['settings', 'menu', 'support', 'connect', 'account'] as const;
export type FeedbackPlace = (typeof FEEDBACK_PLACES)[number];
export const isFeedbackPlace = (v: unknown): v is FeedbackPlace => (FEEDBACK_PLACES as readonly unknown[]).includes(v);

/** The note as kept: control characters out, line breaks kept (at most one empty line), trimmed; null when empty or too long. */
export function cleanFeedback(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const text = v
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text && [...text].length <= FEEDBACK_MAX ? text : null;
}

export const FEEDBACK_WORDS = {
  ko: {
    open: '의견 보내기',
    title: '의견 보내기',
    lead: '막힌 곳, 이상한 숫자, 바라는 기능 무엇이든 좋아요. 만든 사람이 직접 읽고 메일로 답해요.',
    places: { settings: '설정', menu: '메뉴', support: '문의', connect: 'PC 연결', account: '계정 상세' } satisfies Record<FeedbackPlace, string>,
    /** The lead when opened from an account's detail sheet. */
    about: (name: string) => `${name} 카드에서 이상한 숫자나 막힌 곳을 알려 주세요. 만든 사람이 직접 읽고 메일로 답해요.`,
    /** Where it came from, for the admin: «Claude 카드». */
    card: (name: string) => `${name} 카드`,
    label: '보낼 내용',
    placeholder: '예: 연결했는데 Antigravity 카드가 안 보여요',
    sends: '어느 화면에서 보냈는지와 기기 종류, 앱이면 앱 버전을 함께 보내요.',
    replyTo: '답장 받을 메일',
    send: '보내기',
    sending: '보내는 중…',
    doneTitle: '잘 받았어요',
    done: '읽고 메일로 답할게요.',
    close: '닫기',
    tooMany: `지금은 더 보낼 수 없어요. 24시간 동안 ${FEEDBACK_PER_DAY}개까지 보낼 수 있어요. 급하면 ${FEEDBACK_MAIL}로 메일을 보내 주세요.`,
    failed: '보내지 못했어요. 인터넷 연결을 확인하고 다시 보내 주세요.',
    signedOut: '로그인하면 여기서 바로 보낼 수 있어요. 메일로 보내도 돼요.',
    mail: `${FEEDBACK_MAIL}로 메일 보내기`,
    /** The one-line links at the places people get stuck. */
    connectAsk: '연결이 안 되나요? 알려 주세요',
    accountAsk: '숫자가 이상한가요? 알려 주세요',
    /** /support */
    pageTitle: '문의와 의견',
    pageLead: '막힌 곳이나 바라는 기능을 알려 주세요. 만든 사람이 직접 읽고 답해요.',
    pageMail: '메일로도 받아요',
    signIn: '로그인하고 보내기',
  },
  en: {
    open: 'Send feedback',
    title: 'Send feedback',
    lead: 'Something stuck, a number that looks wrong, a feature you want: anything helps. The person who makes Usage.day reads every note and replies by email.',
    places: { settings: 'Settings', menu: 'Menu', support: 'Support', connect: 'PC connect', account: 'Account details' } satisfies Record<FeedbackPlace, string>,
    about: (name: string) => `Tell us what looks off on the ${name} card. The person who makes Usage.day reads every note and replies by email.`,
    card: (name: string) => `${name} card`,
    label: 'Your note',
    placeholder: "e.g. I connected Antigravity but its card doesn't show",
    sends: 'The screen you sent it from and the kind of device go with it, plus the app version in the app.',
    replyTo: 'Replies go to',
    send: 'Send',
    sending: 'Sending…',
    doneTitle: 'Got it, thanks',
    done: "We'll read it and reply by email.",
    close: 'Close',
    tooMany: `You can't send more right now: up to ${FEEDBACK_PER_DAY} notes every 24 hours. If it's urgent, email ${FEEDBACK_MAIL}.`,
    failed: "Couldn't send it. Check your connection and try again.",
    signedOut: 'Sign in to send it from here, or email us.',
    mail: `Email ${FEEDBACK_MAIL}`,
    connectAsk: 'Not connecting? Let us know',
    accountAsk: 'Numbers look off? Let us know',
    pageTitle: 'Support and feedback',
    pageLead: 'Tell us what got in the way or what you want. The person who makes Usage.day reads every note and replies.',
    pageMail: 'Email works too',
    signIn: 'Sign in to send',
  },
} as const;
