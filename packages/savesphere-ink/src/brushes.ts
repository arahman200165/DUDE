/**
 * The three stock brushes (PD-220), ported from `ink/brush/stock_brushes.cc` (google/ink, Apache-2.0; see NOTICE).
 *
 *   input model   sliding-window average over 20 ms, upsampled to 1/180 s
 *   marker        circular tip, constant size
 *   pressure pen  circular tip; the size is multiplied by the product of
 *                   - the end taper: the distance remaining from 3 brush sizes to 0 maps 1.0 to 0.75
 *                   - the direction: the normalised y of the travel direction from 0.45 to 0.65 maps 1.0 to 1.17, damped over 25 ms
 *                   - the lateral acceleration: -80 to -230 cm/s^2 maps 1.0 to 1.25, damped over 25 ms
 *                   - the stylus pressure: 0.8 to 1.0 maps 1.0 to 1.5, damped over 30 ms
 *   highlighter   chisel tip: scale (0.25, 1.0), corner rounding 1.0 (an ellipse), rotated 150 degrees
 *
 * Not ported (recorded as test debt in PD-220): the prediction fade-out, the highlighter's end-opacity bump and the
 * mesh anti-aliasing shader (outlines are emitted, the rasterizer anti-aliases).
 */
import type { BrushFamily, Tool } from './types.js';

export interface BrushDefinition {
  family: BrushFamily;
  tool: Tool;
  tip: 'round' | 'chisel';
  /** The three widths offered per tool (PD-221), in container units. */
  sizes: readonly [number, number, number];
  defaultSize: number;
  defaultColor: string;
  /** Whether pressure changes the width. */
  pressureSensitive: boolean;
}

export const BRUSH_DEFINITIONS: Readonly<Record<BrushFamily, BrushDefinition>> = Object.freeze({
  'pressure-pen': { family: 'pressure-pen', tool: 'pen', tip: 'round', sizes: [1.6, 2.4, 4], defaultSize: 2.4, defaultColor: 'auto', pressureSensitive: true },
  marker: { family: 'marker', tool: 'pen', tip: 'round', sizes: [2, 3, 5], defaultSize: 3, defaultColor: 'auto', pressureSensitive: false },
  highlighter: { family: 'highlighter', tool: 'highlighter', tip: 'chisel', sizes: [10, 16, 24], defaultSize: 16, defaultColor: '#ffe60066', pressureSensitive: false },
});

export const BRUSH_FAMILIES: readonly BrushFamily[] = Object.freeze(['pressure-pen', 'marker', 'highlighter']);
export const TOOLS: readonly Tool[] = Object.freeze(['pen', 'highlighter']);

/** The brush family a tool starts with. */
export const defaultBrushFor = (tool: Tool): BrushFamily => (tool === 'highlighter' ? 'highlighter' : 'pressure-pen');

/** The input model every stock brush shares. */
export const INPUT_MODEL = Object.freeze({ windowMs: 20, upsampleMs: 1000 / 180 });

/** Pressure-pen size behaviours: ranges are [from, to] mapping to a multiplier of 1 + gain (taper: 1 - gain). */
export const PRESSURE_PEN = Object.freeze({
  taper: { remainingBrushSizes: [0, 3] as const, gain: 0.25 },
  directionY: { range: [0.45, 0.65] as const, gain: 0.17, dampMs: 25 },
  lateralAcceleration: { range: [-80, -230] as const, gain: 0.25, dampMs: 25 },
  pressure: { range: [0.8, 1.0] as const, gain: 0.5, dampMs: 30 },
});

/** The highlighter's chisel tip: ellipse semi-axes are (widthScale * size / 2, size / 2), rotated by `rotationDeg`. */
export const HIGHLIGHTER_TIP = Object.freeze({ widthScale: 0.25, rotationDeg: 150, segments: 20 });

/** Modeled points closer than this to the previous kept point are dropped, to bound outline size. */
export const MIN_MODELED_SPACING = 0.3;
