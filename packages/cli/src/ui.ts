/** The terminal's language: Korean when the locale says so, English otherwise. */
export type Lang = 'ko' | 'en';

/** Windows sets no LANG: there the system's own locale (Intl) speaks for the person. */
export function detectLang(
  env: Record<string, string | undefined> = process.env,
  systemLocale = Intl.DateTimeFormat().resolvedOptions().locale,
): Lang {
  return /^ko/i.test(env.LC_ALL || env.LC_MESSAGES || env.LANG || systemLocale) ? 'ko' : 'en';
}

/** Quiet ANSI accents for a terminal; plain text for logs, pipes and `NO_COLOR`. */
export function paint(color = false) {
  const wrap = (open: number, close: number) => (s: string) => (color ? `\x1b[${open}m${s}\x1b[${close}m` : s);
  return { ok: wrap(32, 39), fail: wrap(31, 39), dim: wrap(2, 22), bold: wrap(1, 22) };
}

export type Paint = ReturnType<typeof paint>;
