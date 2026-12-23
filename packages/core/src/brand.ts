/**
 * The product's name and public address, in one place. Every page title, snippet, connect script
 * and widget default reads these, so a rename touches this file only.
 *
 * Internal identifiers stay as they are on purpose: `~/.ai-usage-widget/` and the LaunchAgent label
 * already live on people's computers, and renaming them would orphan what is installed.
 */
export const BRAND_CONFIG = {
  name: 'Usage.day',
  /** What it is, after the name: the page title, link previews and store listings say `Usage.day - AI Usage Widget`. */
  tagline: { en: 'AI Usage Widget', ko: 'AI 사용량 위젯' },
  /** Default public site; a deployment's own address (PUBLIC_URL / the page origin) wins. */
  publicOrigin: 'https://usage.day',
  /**
   * Where the connect script and CLI can be read in full: a public copy of packages/cli,
   * collectors-local and core, pushed at each deploy (scripts/export-public-cli.mjs).
   */
  sourceUrl: 'https://github.com/hismethod/usage-day-cli',
  /** The phone app's deep-link scheme: Clerk's `aiusage://sso-callback` and widget taps. */
  appScheme: 'aiusage',
  /** The published apps' store pages. */
  appStoreUrl: 'https://apps.apple.com/app/id6840303987',
  playStoreUrl: 'https://play.google.com/store/apps/details?id=app.aiusage.mobile',
} as const;

/**
 * The app mark, "Aperture Meter": a disc cut into four petals, the gaps between them leaving a
 * four-point star. Three petals are lit and one is dimmed (the share used). Drawn in the 1024
 * app-icon square, where the disc is 600 across; `viewBox` crops to the disc for inline use.
 * The icon files are baked from this by `packages/mobile/scripts/render-app-icons.mjs`.
 */
export const APP_MARK = {
  viewBox: '212 212 600 600',
  lit: 'M523 212.2A300 300 0 0 1 811.8 501L736 501Q535.78 488.22 523 288ZM811.8 523A300 300 0 0 1 523 811.8L523 736Q535.78 535.78 736 523ZM501 811.8A300 300 0 0 1 212.2 523L288 523Q488.22 535.78 501 736Z',
  used: 'M212.2 501A300 300 0 0 1 501 212.2L501 288Q488.22 488.22 288 501Z',
  /** The star the four petals leave open between them, lit on Christmas Day (web and README widgets). */
  star: 'M523 288Q535.78 488.22 736 501V523Q535.78 535.78 523 736H501Q488.22 535.78 288 523V501Q488.22 488.22 501 288Z',
  /** The used petal's opacity wherever the mark is one colour (header, favicon, themed icon). */
  usedOpacity: 0.3,
} as const;

/** The Mac app, always the newest (packages/mac/scripts/release.sh puts it there). */
export const MAC_APP_DOWNLOAD_URL = 'https://download.usage.day/mac/Usage.day.dmg';

// The Windows app's address is not here: the `windows-app` switch on /admin turns it on and the
// server's WINDOWS_APP_URL var says where (`GET /v1/features`), so it opens without a release.

/** `https://usage.day/u/<handle>.svg`: the README widget address of a public profile. */
export function publicWidgetSvgUrl(origin: string, handle: string, theme?: 'light' | 'dark'): string {
  const base = `${origin.replace(/\/+$/, '')}/u/${encodeURIComponent(handle)}.svg`;
  return theme ? `${base}?theme=${theme}` : base;
}

/**
 * usage.day/trust (#348): what a connected computer reads and sends, who sees it, how long it stays,
 * in pictures. English at the address, Korean at `?lang=ko`, as the search landing pages. Every place a
 * worry starts (the first numbers, a computer's name, the app's account sign-in) links here.
 */
export function trustPath(lang: 'en' | 'ko'): string {
  return lang === 'ko' ? '/trust?lang=ko' : '/trust';
}

/** `Usage.day - AI Usage Widget`: the front page's title and the name the stores list. */
export function brandTitle(lang: 'en' | 'ko'): string {
  return `${BRAND_CONFIG.name} - ${BRAND_CONFIG.tagline[lang]}`;
}

/**
 * The one line a person pastes into a terminal to connect that computer: `sh` for macOS, Linux,
 * WSL and Git Bash, `powershell` for a Windows PowerShell window.
 */
export function connectCommand(origin: string, code: string, shell: 'sh' | 'powershell' = 'sh'): string {
  const base = origin.replace(/\/+$/, '');
  return shell === 'powershell' ? `irm ${base}/c/${code}.ps1 | iex` : `curl -fsSL ${base}/c/${code} | sh`;
}

/** GitHub logins: letters, digits and single hyphens, at most 39 characters. */
export const GITHUB_HANDLE_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
