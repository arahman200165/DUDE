/**
 * Colour contrast for the ink colour picker (PD-219): an explicit ink colour is content data and renders as stored, so the picker
 * only warns when the chosen colour would be hard to see on the current theme. The UI calls `contrastWarning(colour, background)`
 * with the computed background colour of the ink container.
 */
import { AUTO_COLOR } from '@dude-devtools/savesphere-ink';

/** A WCAG contrast ratio below this warns (3:1 is the WCAG minimum for graphical objects). */
export const CONTRAST_WARN_BELOW = 3;

export interface Rgb {
  /** 0 to 255. */
  r: number;
  g: number;
  b: number;
  /** 0 to 1. */
  a: number;
}

const NAMED: Record<string, Rgb> = {
  black: { r: 0, g: 0, b: 0, a: 1 },
  white: { r: 255, g: 255, b: 255, a: 1 },
  transparent: { r: 0, g: 0, b: 0, a: 0 },
};

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

function channel(token: string, scale: number): number | null {
  const t = token.trim();
  const value = t.endsWith('%') ? (Number(t.slice(0, -1)) / 100) * scale : Number(t);
  return Number.isFinite(value) && t !== '' ? value : null;
}

/** Parse `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`, `rgb()` and `rgba()` (comma or space syntax), `black`, `white`, `transparent`. Anything else is null. */
export function parseCssColor(input: string): Rgb | null {
  const s = input.trim().toLowerCase();
  if (s in NAMED) return { ...NAMED[s]! };
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(s);
  if (hex) {
    let h = hex[1]!;
    if (h.length <= 4) h = [...h].map(c => c + c).join('');
    return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1 };
  }
  const fn = /^rgba?\(([^)]*)\)$/.exec(s);
  if (!fn) return null;
  const parts = fn[1]!.split(/[\s,/]+/).filter(Boolean);
  if (parts.length < 3 || parts.length > 4) return null;
  const r = channel(parts[0]!, 255);
  const g = channel(parts[1]!, 255);
  const b = channel(parts[2]!, 255);
  const a = parts[3] === undefined ? 1 : channel(parts[3], 1);
  if (r === null || g === null || b === null || a === null) return null;
  return { r: clamp(r, 0, 255), g: clamp(g, 0, 255), b: clamp(b, 0, 255), a: clamp(a, 0, 1) };
}

function linear(v: number): number {
  const c = v / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** WCAG relative luminance, 0 to 1. */
export const relativeLuminance = (c: Pick<Rgb, 'r' | 'g' | 'b'>): number => 0.2126 * linear(c.r) + 0.7152 * linear(c.g) + 0.0722 * linear(c.b);

/** WCAG contrast ratio of two opaque colours, 1 to 21. */
export function contrastRatio(a: Pick<Rgb, 'r' | 'g' | 'b'>, b: Pick<Rgb, 'r' | 'g' | 'b'>): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Composite a translucent colour over an opaque backdrop. */
export const over = (fg: Rgb, bg: Pick<Rgb, 'r' | 'g' | 'b'>): Rgb => ({
  r: fg.r * fg.a + bg.r * (1 - fg.a),
  g: fg.g * fg.a + bg.g * (1 - fg.a),
  b: fg.b * fg.a + bg.b * (1 - fg.a),
  a: 1,
});

export interface ContrastWarning {
  /** The contrast ratio of the colour as it will look (its alpha composited over the background). */
  readonly ratio: number;
  readonly threshold: number;
}

/**
 * A warning when `colour` (`auto`, `#rrggbb` or `#rrggbbaa`) has a WCAG contrast ratio under 3:1 on `backgroundCssColor`, otherwise null.
 * `auto` never warns (it is the theme foreground by construction). A translucent colour, such as the default highlighter yellow, is
 * judged as it looks over the background. A background that cannot be parsed, or is fully transparent, gives null: the helper
 * does not guess. The warning is advice and never blocks the choice.
 */
export function contrastWarning(colour: string, backgroundCssColor: string): ContrastWarning | null {
  if (colour === AUTO_COLOR) return null;
  const fg = parseCssColor(colour);
  const bg = parseCssColor(backgroundCssColor);
  if (!fg || !bg || bg.a === 0) return null;
  const ratio = contrastRatio(over(fg, bg), bg);
  return ratio < CONTRAST_WARN_BELOW ? { ratio, threshold: CONTRAST_WARN_BELOW } : null;
}
