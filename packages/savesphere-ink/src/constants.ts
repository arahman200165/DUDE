/** Fixed values of the ink model (PD-219). Changing any of them changes stored data or merge behaviour. */

/**
 * The portable unit length: one container unit is one CSS pixel at 96 dpi, in centimetres.
 * The pressure pen's speed and lateral-acceleration behaviours depend on it, so every renderer and the Android
 * wet layer use this value instead of the display's real density.
 */
export const PORTABLE_UNIT_CM = 2.54 / 96;

export const INK_LIMITS = {
  /** Strokes in one ink container (an ink block, an image overlay, a PDF page layer or a canvas). */
  maxStrokesPerContainer: 4000,
  /** Encoded ink in one note, counted as the sum over strokes of blob bytes plus `strokeByteOverhead`. */
  maxInkBytesPerNote: 3 * 1024 * 1024,
  /** Bytes counted per stroke on top of its blob (the nested map's own cost). */
  strokeByteOverhead: 32,
  /** A longer stroke is split into pieces (50 s of input at 240 Hz, about 40 KB). */
  maxPointsPerStroke: 12000,
  /** Strokes per transaction for lasso transform and recolour writes (at most 32 KB per transaction). */
  transformChunk: 500,
  /** Strokes per transaction for paste and import (54 KB). */
  pasteChunk: 400,
  /** A transaction also closes once its strokes reach this many bytes, so one update stays under the 64 KiB transaction limit. */
  transactionByteBudget: 48 * 1024,
} as const;
