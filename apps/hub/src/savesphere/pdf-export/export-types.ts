/**
 * The shapes the annotated-copy export passes between its parts (32-SS4, Milestone 980, PD-227). JSON only: the plan is built in the Hub from the `pdf-annotations` document (`export-plan.ts`) and written to a file
 * the worker child reads next to the PDF, so the child never sees Yjs, the database or the blob store.
 */
import type { SaveSpherePdfExportErrorCode } from '@dude-devtools/contracts/hub';

/** Everything the plan carries is in the units of the layer (see `@dude-devtools/savesphere-pdf` `types.ts`): quads and points in PDF user space of the page, ink in ink space (1/96 inch, top-left of the crop box, y down). */
export interface PlanMarkup {
  id: string;
  kind: 'highlight' | 'underline' | 'strikeout';
  /** 8 numbers per quad in `QuadPoints` order. */
  quads: number[][];
  /** `#rrggbb` (the plan builder fills in the kind's default). */
  color: string;
  /** The text of the comments attached to this markup, joined by a blank line: the annotation's `Contents` and its popup. */
  comment?: string;
}

/** A comment on a point of the page: a `Text` annotation (a note icon) with a popup. */
export interface PlanNote {
  id: string;
  point: [number, number];
  text: string;
  color: string;
}

export interface PlanTextBox {
  id: string;
  /** The top-left corner in user space; the box covers `[x, x + width] x [y - height, y]`. */
  x: number;
  y: number;
  width: number;
  height: number;
  fontSize: number;
  text: string;
  color: string;
}

/** One stroke of the page's ink, the placing transform already applied, in ink space. */
export interface PlanStroke {
  id: string;
  /** The brush size in ink units. */
  size: number;
  /** `#rrggbb` or `#rrggbbaa`; `auto` (the theme foreground) is written as black. */
  color: string;
  highlighter: boolean;
  points: Array<[number, number]>;
}

export interface PlanPage {
  pageIndex: number;
  markup: PlanMarkup[];
  notes: PlanNote[];
  textBoxes: PlanTextBox[];
  ink: PlanStroke[];
}

export interface ExportPlan {
  pages: PlanPage[];
  /** What the plan holds, counted before the PDF is touched (markup, notes, text boxes and strokes). */
  annotations: number;
  /** Pieces of the layer the plan left out (an orphaned comment, an empty comment or text box, a malformed entry is not counted: readers skip it). */
  skipped: number;
}

export type ExportWarningCode = 'unsupported-text' | 'page-out-of-range' | 'no-appearance';

export interface ExportWarning {
  code: ExportWarningCode;
  /** The annotation id (or the page index for `page-out-of-range`), never a text. */
  id: string;
}

export interface ExportOptions {
  flatten: boolean;
  /** The author written to `T`; default `DUDE`. Specs pin it. */
  author?: string;
  /** The instant written to `CreationDate` and `M`; default now. Specs pin it. */
  date?: Date;
}

export type ExportResult =
  | { ok: true; bytes: Uint8Array; written: number; warnings: ExportWarning[]; flattened: boolean; pages: number }
  | { ok: false; code: SaveSpherePdfExportErrorCode };
