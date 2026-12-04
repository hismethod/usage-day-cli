/**
 * "어디서 알게 되셨나요?" (issue #273): the web asks it once after the first numbers arrive; the server
 * keeps one of these with the person (users.heard_from). The one list of choices, in the order shown,
 * with their names: adding or taking one away is this list alone (the web, /admin and the server read it).
 * Kinds only, never a service's name (the admin, 2026-12-04): the details are theirs to type.
 * `note`: picking it opens an optional line with this prompt (which site, what they searched, which store,
 * where else), kept as heard_note.
 */
export const HEARD = {
  community: { ko: '커뮤니티·사이트', en: 'A community or site', note: { ko: '어느 사이트였나요?', en: 'Which site was it?' } },
  search: { ko: '검색', en: 'Search', note: { ko: '무엇을 검색하셨나요?', en: 'What did you search for?' } },
  store: { ko: '앱 스토어', en: 'An app store', note: { ko: '어느 스토어였나요?', en: 'Which store was it?' } },
  friend: { ko: '지인 소개', en: 'A friend or coworker', note: null },
  other: { ko: '그 밖', en: 'Somewhere else', note: { ko: '어디서 보셨는지 적어 주세요', en: 'Where did you see it?' } },
} as const;
export type HeardChoice = keyof typeof HEARD;
export const HEARD_CHOICES = Object.keys(HEARD) as HeardChoice[];

/** Longest typed detail (a site, a search, a store, where else), and for what they hoped it would do. */
export const HEARD_NOTE_MAX = 60;
export const HOPED_FOR_MAX = 140;

export const isHeardChoice = (v: unknown): v is HeardChoice => (HEARD_CHOICES as readonly unknown[]).includes(v);

/** Typed words made one line and cut to `max` characters; empty is none. */
export function cleanAnswer(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const one = [...v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()].slice(0, max).join('').trim();
  return one || null;
}
