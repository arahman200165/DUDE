/**
 * The SaveSphere ink authoring settings (32-SS4, Milestone 970; PD-221, PD-235). Stable key names, defaults and decoders shared by the web and
 * Electron editor shell and the Settings > SaveSphere section. Pure and dependency free.
 *
 * `drawWithFingerOrMouse` is a per-device choice (`device` scope, never synced). The default tool, default colour and the two width indexes are
 * environment preferences. The width is stored as an index (0 thin, 1 medium, 2 thick) so it follows each brush family's own three stock widths.
 */
export const INK_SETTINGS_NAMESPACE = 'savesphere.ink';
export const INK_DRAW_WITH_FINGER_KEY = 'drawWithFingerOrMouse';
export const INK_DEFAULT_TOOL_KEY = 'defaultTool';
export const INK_DEFAULT_COLOUR_KEY = 'defaultColour';
export const INK_PEN_WIDTH_KEY = 'penWidthIndex';
export const INK_HIGHLIGHTER_WIDTH_KEY = 'highlighterWidthIndex';

/** The tools a default may name (the toolbar's own tools; the same names as `InkToolName` in `@dude-devtools/savesphere-editor`). */
export const INK_DEFAULT_TOOLS = ['pen', 'highlighter', 'eraser', 'partial-eraser', 'lasso'] as const;
export type InkDefaultTool = (typeof INK_DEFAULT_TOOLS)[number];

export const INK_DEFAULT_TOOL: InkDefaultTool = 'pen';
/** `auto` follows the theme foreground on every theme (PD-219). */
export const INK_DEFAULT_COLOUR = 'auto';
export const INK_DEFAULT_WIDTH_INDEX = 1;

export type InkWidthIndex = 0 | 1 | 2;

/** A stored value counts only when it is exactly `true`. */
export const isInkDrawWithFingerOn = (stored: unknown): boolean => stored === true;

export const decodeInkDefaultTool = (raw: unknown): InkDefaultTool | null => (typeof raw === 'string' && (INK_DEFAULT_TOOLS as readonly string[]).includes(raw) ? (raw as InkDefaultTool) : null);

/** `auto`, `#rrggbb` or `#rrggbbaa`; anything else is null (the default applies). */
export const decodeInkDefaultColour = (raw: unknown): string | null => (typeof raw === 'string' && (raw === 'auto' || /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(raw)) ? raw.toLowerCase() : null);

export const decodeInkWidthIndex = (raw: unknown): InkWidthIndex | null => (raw === 0 || raw === 1 || raw === 2 ? raw : null);
