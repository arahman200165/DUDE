import { contrastWarning, parseCssColor, type BrushedTool, type ConvertToTextPlan, type InkToolName } from '@dude-devtools/savesphere-editor';
import type { InkPaper } from '@dude-devtools/savesphere-doc';
import { HIGHLIGHTER_SWATCHES, PEN_SWATCHES, type InkSwatch } from '../../../../core/savesphere/savesphere-ink-palette';

/**
 * The pure half of the ink toolbar (32-SS4, Milestone 970; PD-221): the tool, width, colour and paper choices, and the contrast sentence. No Angular and no DOM, so a spec pins it. Swatch colours are ink content data (an explicit ink colour renders as stored, PD-219), not theme colours: the toolbar
 * draws them with an inline style, and `auto` (the default, the theme foreground) is its own swatch.
 */
export interface InkToolButton {
  readonly tool: InkToolName;
  readonly label: string;
  readonly text: string;
}

export const INK_TOOL_BUTTONS: readonly InkToolButton[] = [
  { tool: 'pen', label: 'Pen', text: 'Pen' },
  { tool: 'highlighter', label: 'Highlighter', text: 'Highlight' },
  { tool: 'eraser', label: 'Stroke eraser (removes whole strokes)', text: 'Erase' },
  { tool: 'partial-eraser', label: 'Partial eraser (cuts strokes where it passes)', text: 'Cut' },
  { tool: 'lasso', label: 'Lasso (select, move, resize, recolour, copy and delete strokes)', text: 'Lasso' },
];

export { AUTO_SWATCH, HIGHLIGHTER_SWATCHES, PEN_SWATCHES, WIDTH_LABELS, type InkSwatch } from '../../../../core/savesphere/savesphere-ink-palette';

export const PAPER_OPTIONS: ReadonlyArray<{ readonly paper: InkPaper; readonly label: string }> = [
  { paper: 'none', label: 'Plain' },
  { paper: 'ruled', label: 'Ruled' },
  { paper: 'grid', label: 'Grid' },
  { paper: 'dotted', label: 'Dotted' },
];

export const CONVERT_WAITING_HINT = 'Recognizing the selection. It converts to text as soon as the recognized text is ready.';

export interface ConvertButtonView {
  /** The button can act now: convert, or ask for recognition and wait for it. Otherwise it is `aria-disabled`. */
  readonly enabled: boolean;
  /** The tooltip and the accessible description: why it is unavailable, or what it will do. */
  readonly hint: string;
}

/**
 * The "Convert to text" button (Milestone 974, PD-223). Enabled when the selection is already recognized, or when this device has a ready recognizer and the selection simply has not been
 * recognized yet (the click asks for recognition and the button converts when the text arrives). Every other state is disabled with the sentence that says why, so it is never a dead button.
 */
export function convertButtonView(plan: ConvertToTextPlan, editable: boolean, waiting: boolean): ConvertButtonView {
  if (!editable) return { enabled: false, hint: 'The note cannot be edited right now.' };
  if (waiting) return { enabled: false, hint: CONVERT_WAITING_HINT };
  return { enabled: plan.available || plan.waitable, hint: plan.message };
}

export const isBrushedTool = (tool: InkToolName): tool is BrushedTool => tool === 'pen' || tool === 'highlighter';

export function swatchesFor(tool: InkToolName): readonly InkSwatch[] {
  return tool === 'highlighter' ? HIGHLIGHTER_SWATCHES : PEN_SWATCHES;
}

/** The diameter in CSS pixels of the dot drawn on each width button (a visual hint only; the real widths are the brush's three stock sizes). */
export const WIDTH_DOT_PX: readonly [number, number, number] = [3, 5, 8];

/**
 * The sentence shown under the swatches when the chosen pen colour is hard to see on the current theme, or null. It is advice only (the colour stays as chosen). `auto` and the
 * highlighter never warn: `auto` follows the theme by construction, and a highlight is meant to be translucent over the text it marks.
 */
export function inkContrastMessage(tool: InkToolName, colour: string, backgroundCssColor: string): string | null {
  if (tool !== 'pen') return null;
  const warning = contrastWarning(colour, backgroundCssColor);
  if (warning === null) return null;
  return `Low contrast on this theme (${warning.ratio.toFixed(1)} to 1). The colour is kept as chosen, but it may be hard to read here. Auto always follows the theme.`;
}

/**
 * A computed CSS colour as something `contrastWarning` can parse. Browsers return `rgb()` for most colours but `color(srgb ...)` or `oklch()` for modern colour spaces, so an unparseable value
 * is normalised through a 2D canvas (`fillStyle` reads back as `#rrggbb` or `rgba()`); where no canvas exists the original is returned and the helper simply does not warn.
 */
export function normalizeCssColor(value: string, doc: Document): string {
  if (parseCssColor(value) !== null || value.trim() === '') return value;
  try {
    const ctx = doc.createElement('canvas').getContext('2d');
    if (ctx === null) return value;
    ctx.fillStyle = '#000000';
    ctx.fillStyle = value;
    return String(ctx.fillStyle);
  } catch {
    return value;
  }
}
