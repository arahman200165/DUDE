import type { InkColor } from './types.js';

export const AUTO_COLOR = 'auto';

export interface Rgba {
  /** 0 to 255. */
  r: number;
  g: number;
  b: number;
  /** 0 to 1. */
  a: number;
}

const HEX = /^#([0-9a-fA-F]{6})([0-9a-fA-F]{2})?$/;

export const isInkColor = (color: string): boolean => color === AUTO_COLOR || HEX.test(color);

/** Parse `#rrggbb` or `#rrggbbaa`; `auto` and anything unparseable resolve to `fallback` (the theme foreground). */
export function parseInkColor(color: InkColor, fallback: string = '#000000'): Rgba {
  const m = HEX.exec(color === AUTO_COLOR ? fallback : color) ?? HEX.exec('#000000')!;
  const hex = m[1]!;
  const a = m[2] === undefined ? 1 : parseInt(m[2], 16) / 255;
  return { r: parseInt(hex.slice(0, 2), 16), g: parseInt(hex.slice(2, 4), 16), b: parseInt(hex.slice(4, 6), 16), a };
}

export const toHex6 = (c: Rgba): string => '#' + [c.r, c.g, c.b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
