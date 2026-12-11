/**
 * The ink colour swatches and width names shared by the editor's ink toolbar and Settings > SaveSphere (Milestone 970; PD-219, PD-221). Plain data, no editor import, so the Settings chunk does not
 * pull in the editor. Swatch colours are ink content data (an explicit ink colour renders as stored), not theme colours; `auto` is the default and follows the theme foreground.
 */
export interface InkSwatch {
  /** The ink colour value (`auto` or `#rrggbb[aa]`). */
  readonly color: string;
  readonly label: string;
}

export const AUTO_SWATCH: InkSwatch = { color: 'auto', label: 'Auto (follows the theme)' };

/** Pen and lasso recolour swatches. */
export const PEN_SWATCHES: readonly InkSwatch[] = [
  AUTO_SWATCH,
  { color: '#d32f2f', label: 'Red' },
  { color: '#f57c00', label: 'Orange' },
  { color: '#388e3c', label: 'Green' },
  { color: '#1976d2', label: 'Blue' },
  { color: '#7b1fa2', label: 'Purple' },
  { color: '#000000', label: 'Black' },
  { color: '#ffffff', label: 'White' },
];

/** Highlighter swatches are translucent (alpha 0x66, like the stock yellow). */
export const HIGHLIGHTER_SWATCHES: readonly InkSwatch[] = [
  { color: '#ffe60066', label: 'Yellow' },
  { color: '#76ff0366', label: 'Green' },
  { color: '#00e5ff66', label: 'Cyan' },
  { color: '#ff408166', label: 'Pink' },
  { color: '#ff910066', label: 'Orange' },
];

export const WIDTH_LABELS = ['Thin', 'Medium', 'Thick'] as const;

