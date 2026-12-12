import type * as Y from 'yjs';
import { AnnotationLayer, DEFAULT_ANNOTATION_COLORS } from '@dude-devtools/savesphere-pdf/annotations';
import type { PlacedStroke } from '@dude-devtools/savesphere-ink';
import type { ExportPlan, PlanMarkup, PlanNote, PlanPage, PlanStroke, PlanTextBox } from './export-types.js';

/**
 * The export plan of a `pdf-annotations` document (32-SS4, Milestone 980, PD-227): what the engine needs to write, read through the Milestone 976 model (`AnnotationLayer`), so a malformed or unknown entry is
 * skipped exactly as the viewer skips it. A markup annotation takes the text of the comments attached to it as its own comment; a comment on a point becomes a note; a text box keeps its text; the page's ink
 * becomes strokes in ink space with each stroke's placing transform applied. Nothing here reads the PDF, and nothing writes the document.
 */
const HEX_COLOR = /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i;

function strokeOf(stroke: PlacedStroke): PlanStroke | undefined {
  const m = stroke.transform;
  const points: Array<[number, number]> = [];
  for (const p of stroke.points) {
    const x = m === undefined ? p.x : m[0] * p.x + m[2] * p.y + m[4];
    const y = m === undefined ? p.y : m[1] * p.x + m[3] * p.y + m[5];
    if (Number.isFinite(x) && Number.isFinite(y)) points.push([x, y]);
  }
  if (points.length === 0) return undefined;
  // A transform that scales the stroke scales its width too (the larger axis, as the renderer does for a uniform scale).
  const scale = m === undefined ? 1 : Math.max(Math.hypot(m[0], m[1]), Math.hypot(m[2], m[3])) || 1;
  return {
    id: stroke.id,
    size: Math.max(0.1, stroke.size * scale),
    color: HEX_COLOR.test(stroke.color) ? stroke.color : '#000000',
    highlighter: stroke.tool === 'highlighter',
    points,
  };
}

export function buildExportPlan(doc: Y.Doc): ExportPlan {
  const layer = new AnnotationLayer(doc);
  const pageIndexes = [...new Set([...layer.pages(), ...layer.inkPages()])].sort((a, b) => a - b);
  const pages: PlanPage[] = [];
  let annotations = 0;
  let skipped = 0;
  for (const pageIndex of pageIndexes) {
    const entries = layer.list(pageIndex);
    const markup = new Map<string, PlanMarkup>();
    const notes: PlanNote[] = [];
    const textBoxes: PlanTextBox[] = [];
    for (const entry of entries) {
      if (entry.kind === 'highlight' || entry.kind === 'underline' || entry.kind === 'strikeout') {
        markup.set(entry.id, { id: entry.id, kind: entry.kind, quads: entry.anchor.quads.map((q) => [...q]), color: entry.color ?? DEFAULT_ANNOTATION_COLORS[entry.kind] });
      }
    }
    for (const entry of entries) {
      if (entry.kind === 'comment') {
        const text = entry.text.trim();
        if (text.length === 0) { skipped += 1; continue; }
        if ('annotationId' in entry.target) {
          const parent = markup.get(entry.target.annotationId);
          if (parent === undefined) { skipped += 1; continue; }
          parent.comment = parent.comment === undefined ? text : `${parent.comment}\n\n${text}`;
        } else {
          notes.push({ id: entry.id, point: [entry.target.point[0], entry.target.point[1]], text, color: entry.color ?? DEFAULT_ANNOTATION_COLORS.comment });
        }
      } else if (entry.kind === 'textbox') {
        if (entry.text.trim().length === 0) { skipped += 1; continue; }
        textBoxes.push({ id: entry.id, x: entry.rect.x, y: entry.rect.y, width: entry.rect.width, height: entry.rect.height, fontSize: entry.fontSize, text: entry.text, color: entry.color ?? DEFAULT_ANNOTATION_COLORS.textbox });
      }
    }
    const ink: PlanStroke[] = [];
    for (const stroke of layer.pageInk(pageIndex).strokes()) {
      const planned = strokeOf(stroke);
      if (planned === undefined) skipped += 1; else ink.push(planned);
    }
    const count = markup.size + notes.length + textBoxes.length + ink.length;
    if (count === 0) continue;
    annotations += count;
    pages.push({ pageIndex, markup: [...markup.values()], notes, textBoxes, ink });
  }
  return { pages, annotations, skipped };
}
