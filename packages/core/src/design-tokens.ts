/**
 * Shared design tokens for every AI Usage Widget surface: the web dashboard, the SVG / iframe
 * embeds, and the Phase 2 mobile app + native widgets. `docs/design-system.md` is the prose
 * companion; this file is the source of truth for values.
 */

export type ThemeName = 'light' | 'dark';

export const COLOR_TOKENS = {
  light: {
    canvas: '#F5F5F7',
    surface: '#FFFFFF',
    surfaceRaised: '#FFFFFF',
    inset: '#FAFAFA',
    line: 'rgba(0,0,0,0.08)',
    lineStrong: 'rgba(0,0,0,0.16)',
    highlight: 'rgba(255,255,255,0)',
    ink: '#0A0A0A',
    ink2: '#6E6E73',
    ink3: '#A1A1A6',
    onInk: '#FFFFFF',
    fill: 'rgba(118,118,128,0.12)',
    thumb: '#FFFFFF',
    track: 'rgba(0,0,0,0.07)',
    ok: '#1FA855',
    warn: '#F0A000',
    danger: '#E11D48',
    neutral: '#A1A1A6',
  },
  dark: {
    canvas: '#09090B',
    surface: '#111113',
    surfaceRaised: '#18181B',
    inset: '#0C0C0E',
    line: 'rgba(255,255,255,0.08)',
    lineStrong: 'rgba(255,255,255,0.16)',
    highlight: 'rgba(255,255,255,0.06)',
    ink: '#FAFAFA',
    ink2: '#A1A1AA',
    ink3: '#63636B',
    onInk: '#09090B',
    fill: 'rgba(118,118,128,0.24)',
    thumb: '#2A2A2E',
    track: 'rgba(255,255,255,0.10)',
    ok: '#30D158',
    warn: '#FFC53D',
    danger: '#F43F5E',
    neutral: '#5A5A62',
  },
} as const satisfies Record<ThemeName, Record<string, string>>;

export type ColorTokenName = keyof (typeof COLOR_TOKENS)['light'];

export const FONT_STACK = {
  sans: '"Pretendard Variable", Pretendard, -apple-system, BlinkMacSystemFont, "SF Pro Text", Inter, Geist, "Segoe UI", Roboto, "Apple SD Gothic Neo", "Noto Sans KR", sans-serif',
  mono: '"Geist Mono", ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace',
} as const;

/** px size / px line-height / weight / em tracking. All numerals are tabular. */
export const TYPE_SCALE = {
  display: { size: 44, lineHeight: 48, weight: 600, tracking: -0.03 },
  display2: { size: 36, lineHeight: 40, weight: 600, tracking: -0.03 },
  title1: { size: 28, lineHeight: 34, weight: 600, tracking: -0.022 },
  title2: { size: 22, lineHeight: 28, weight: 600, tracking: -0.02 },
  headline: { size: 15, lineHeight: 20, weight: 600, tracking: -0.01 },
  body: { size: 14, lineHeight: 20, weight: 400, tracking: -0.006 },
  callout: { size: 13, lineHeight: 18, weight: 400, tracking: -0.003 },
  caption: { size: 12, lineHeight: 16, weight: 400, tracking: 0 },
  micro: { size: 11, lineHeight: 14, weight: 500, tracking: 0.005 },
} as const;

/** Corner radii in px. `lg` / `xl` / `2xl` are the Apple-widget card curves. */
export const RADIUS = { xs: 6, sm: 8, md: 12, lg: 16, xl: 20, '2xl': 24, full: 999 } as const;

/** 4px spacing rhythm. Card padding is 20, grid gap 16, section gap 32. */
export const SPACING = { 1: 4, 2: 8, 3: 12, 4: 16, 5: 20, 6: 24, 8: 32, 10: 40, 12: 48 } as const;

export const MOTION = {
  ease: {
    /** Crisp decelerate: toggles, hovers, drawers. */
    out: 'cubic-bezier(0.22, 1, 0.36, 1)',
    /** Damped spring (zeta 0.7, 4.6% overshoot): segment thumbs, copy confirmation. */
    spring:
      'linear(0, 0.038 3%, 0.131 6%, 0.299 10%, 0.479 14%, 0.643 18%, 0.78 22%, 0.906 27%, 0.986 32%, 1.028 37%, 1.044 42%, 1.045 47%, 1.037 52%, 1.025 58%, 1.012 65%, 1.004 72%, 0.999 80%, 0.998 90%, 1)',
    /** Used where `linear()` easing is unsupported. */
    springFallback: 'cubic-bezier(0.34, 1.36, 0.64, 1)',
  },
  /** Durations in ms. */
  duration: { instant: 100, fast: 160, base: 240, slide: 420, meter: 900 },
  /** Scale applied while pressed. */
  press: { control: 0.97, card: 0.985 },
} as const;

/** Meter colour escalates on *used* percent; mirrors the server's 85% alert rule. */
export const USAGE_THRESHOLDS = { warnUsedPercent: 70, dangerUsedPercent: 85 } as const;

export type UsageTone = 'ok' | 'warn' | 'danger' | 'muted';

export function resolveUsageTone(
  usedPercent: number,
  windowStatus: 'active' | 'reset_elapsed' | 'stale' = 'active',
): UsageTone {
  if (windowStatus !== 'active') return 'muted';
  if (usedPercent >= USAGE_THRESHOLDS.dangerUsedPercent) return 'danger';
  if (usedPercent >= USAGE_THRESHOLDS.warnUsedPercent) return 'warn';
  return 'ok';
}

/**
 * Meters stay neutral until attention is needed: ink while there is headroom, then amber / rose,
 * and grey once the reading is no longer live. Brand identity comes from the logo, never from an
 * invented accent colour.
 */
export function resolveMeterColor(theme: ThemeName, tone: UsageTone): string {
  const palette = COLOR_TOKENS[theme];
  if (tone === 'warn') return palette.warn;
  if (tone === 'danger') return palette.danger;
  return tone === 'muted' ? palette.neutral : palette.ink;
}

/**
 * Brushed titanium: the one finish for a limit the plan does not have (its closed ring and full
 * bar). Metal, not a hue: it reads as neither a brand colour nor a warning. Logos never take it:
 * official marks keep their own colours. In order: titanium steel, the cool silver glint, warm
 * natural titanium, the machined edge. Light is gunmetal on white, dark is champagne on black.
 * A bar runs through the stops once; a ring runs the closed loop twice, so the glint sits at
 * upper left and lower right like a turned bezel. Every stop is 3:1 or more on its surfaces (see
 * the test).
 */
export const TITANIUM = {
  light: ['#44474C', '#868B93', '#6F6A62', '#2E3033'],
  dark: ['#9F9A90', '#F4F2EC', '#BFB8AB', '#827D74'],
} as const satisfies Record<ThemeName, readonly string[]>;

/**
 * The one hue an embed widget's token graphs may take (its daily bars, bars and heatmap cells), the
 * person's pick, one at a time; ink is the default and the rest of the widget never changes. Limits
 * keep their state colours. The design system's one exception to "no invented colours" (design-system.md 1.3).
 */
export const WIDGET_ACCENTS = {
  ink: { light: COLOR_TOKENS.light.ink, dark: COLOR_TOKENS.dark.ink },
  blue: { light: '#2F6FDE', dark: '#6AA5FF' },
  green: { light: COLOR_TOKENS.light.ok, dark: COLOR_TOKENS.dark.ok },
  sand: { light: '#A17C45', dark: '#D9BE8D' },
} as const satisfies Record<string, Record<ThemeName, string>>;

export type WidgetAccent = keyof typeof WIDGET_ACCENTS;

/** Titanium at `t` (0..1) along the closed loop: the last stop runs back into the first. */
export function titaniumColorAt(theme: ThemeName, t: number): string {
  const stops = TITANIUM[theme];
  const at = (((t % 1) + 1) % 1) * stops.length;
  const from = stops[Math.floor(at) % stops.length]!;
  const to = stops[(Math.floor(at) + 1) % stops.length]!;
  const channel = (i: number) => {
    const [a, b] = [from, to].map((hex) => Number.parseInt(hex.slice(i, i + 2), 16)) as [number, number];
    return Math.round(a + (b - a) * (at % 1))
      .toString(16)
      .padStart(2, '0');
  };
  return `#${channel(1)}${channel(3)}${channel(5)}`.toUpperCase();
}

/**
 * The closed ring of a limit that does not exist, as SVG centred on (0,0), for surfaces without
 * CSS (`conic-gradient(from 270deg, …)` draws the same ring on the web). SVG has no conic
 * gradient, so the sweep is 96 short arcs, enough that no step shows at full strength; each runs
 * half an arc under the next, so no seam shows either. The loop starts at 9 o'clock. No ids: any number of rings
 * can share a document.
 */
export function renderTitaniumRing(opts: { radius: number; stroke: number; theme: ThemeName }): string {
  const { radius, stroke, theme } = opts;
  const count = 96;
  const point = (k: number) => {
    const angle = (k / count) * 2 * Math.PI;
    return `${(radius * Math.sin(angle)).toFixed(1)} ${(-radius * Math.cos(angle)).toFixed(1)}`;
  };
  let arcs = '';
  for (let k = 0; k < count; k += 1) {
    arcs += `<path d="M${point(k)}A${radius} ${radius} 0 0 1 ${point(k + 1.5)}" stroke="${titaniumColorAt(theme, 2 * ((k + 0.5) / count - 0.75))}"/>`;
  }
  return `<g class="aiu-band" fill="none" stroke-width="${stroke}">${arcs}</g>`;
}

/**
 * The words in the number slot of a limit the plan does not have. Quiet secondary type, never a
 * symbol, and once per card, tile or row: the reset slot beside it stays empty. `short` is for
 * the 4×1 tile, where the full Korean phrase does not fit beside the ring.
 */
export const NO_LIMIT_LABEL: Record<'ko' | 'en', { full: string; short: string }> = {
  ko: { full: '제한 없음', short: '무제한' },
  en: { full: 'No limit', short: 'No limit' },
};

function kebab(name: string): string {
  return name.replace(/([a-z])([A-Z0-9])/g, '$1-$2').toLowerCase();
}

function themeDeclarations(theme: ThemeName, prefix: string): string {
  const colors = Object.entries(COLOR_TOKENS[theme]).map(
    ([name, value]) => `--${prefix}-${kebab(name)}:${value};`,
  );
  // One variable per stop, so the ring and bar gradients written in CSS follow the theme.
  const titanium = TITANIUM[theme].map((hex, i) => `--${prefix}-titanium-${i}:${hex};`);
  return [...colors, ...titanium, `color-scheme:${theme};`].join('');
}

/**
 * Emits every token as CSS custom properties. Light is the `:root` default; dark applies under
 * `.dark` (web app) or `[data-theme="dark"]` (iframe embed). `[data-theme="light"]` is a light part
 * of a page that may be dark (the front page's white scenes).
 */
export function buildCssVariables(prefix = 'aiu'): string {
  const radii = Object.entries(RADIUS).map(([name, px]) => `--${prefix}-radius-${name}:${px}px;`);
  const durations = Object.entries(MOTION.duration).map(
    ([name, ms]) => `--${prefix}-duration-${name}:${ms}ms;`,
  );
  const shared = [
    `--${prefix}-font-sans:${FONT_STACK.sans};`,
    `--${prefix}-font-mono:${FONT_STACK.mono};`,
    `--${prefix}-ease-out:${MOTION.ease.out};`,
    `--${prefix}-ease-spring:${MOTION.ease.springFallback};`,
    ...radii,
    ...durations,
  ].join('');
  return [
    `:root{${shared}${themeDeclarations('light', prefix)}}`,
    `[data-theme="light"]{${themeDeclarations('light', prefix)}}`,
    `.dark,[data-theme="dark"]{${themeDeclarations('dark', prefix)}}`,
    `@supports (transition-timing-function:linear(0,1)){:root{--${prefix}-ease-spring:${MOTION.ease.spring};}}`,
  ].join('\n');
}
