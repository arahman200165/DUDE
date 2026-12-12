/**
 * The page outline panel's data (32-SS4, Milestone 977, PD-225): the PDF's own outline as a tree whose entries know their page, the flat rows a panel shows, and the owner's annotations as a
 * list that jumps to a page. Pure: the destination resolver is injected (pdf.js in the viewer, a stub in a spec), and every ceiling is explicit.
 */
import type { AnnotationKind } from '../types.js';

export const OUTLINE_LIMITS = { maxNodes: 5_000, maxDepth: 12, maxTitleChars: 300 } as const;

/** What an outline entry points at, resolved to a page. `x`, `y` and `zoom` are the PDF's own destination hints in user space (null when the destination did not give one). */
export interface DestinationTarget {
  pageIndex: number;
  x: number | null;
  y: number | null;
  zoom: number | null;
  /** `XYZ`, `Fit`, `FitH`, `FitV`, `FitR`, ... as the PDF names it. */
  fit: string;
}

/** The part of a pdf.js outline entry this reads. */
export interface PdfOutlineItem {
  title?: unknown;
  dest?: unknown;
  url?: unknown;
  items?: readonly PdfOutlineItem[];
}

export interface OutlineNode {
  /** Stable within one document: its position in the tree, such as `0.2.1`. */
  id: string;
  title: string;
  level: number;
  /** The page it opens, or null for an entry that opens a link or nothing. */
  pageIndex: number | null;
  target: DestinationTarget | null;
  /** An external link (http or https only), or null. */
  url: string | null;
  children: OutlineNode[];
}

const cleanTitle = (value: unknown): string => {
  const text = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim() : '';
  return text === '' ? '(untitled)' : text.slice(0, OUTLINE_LIMITS.maxTitleChars);
};

/** Only an absolute http(s) URL is ever offered as a link. */
export function safeHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

/** Builds the tree. An entry whose destination cannot be resolved keeps its title and has no page; entries past `maxNodes` or `maxDepth` are dropped. */
export async function buildOutline(items: readonly PdfOutlineItem[] | null | undefined, resolve: (dest: unknown) => Promise<DestinationTarget | null>): Promise<OutlineNode[]> {
  let nodes = 0;
  const walk = async (list: readonly PdfOutlineItem[], level: number, prefix: string): Promise<OutlineNode[]> => {
    const out: OutlineNode[] = [];
    for (let i = 0; i < list.length; i++) {
      if (nodes >= OUTLINE_LIMITS.maxNodes) break;
      nodes++;
      const item = list[i];
      let target: DestinationTarget | null = null;
      if (item.dest !== null && item.dest !== undefined) {
        try {
          target = await resolve(item.dest);
        } catch {
          target = null;
        }
      }
      const id = prefix === '' ? String(i) : `${prefix}.${i}`;
      const children = level + 1 < OUTLINE_LIMITS.maxDepth && Array.isArray(item.items) ? await walk(item.items, level + 1, id) : [];
      out.push({ id, title: cleanTitle(item.title), level, pageIndex: target?.pageIndex ?? null, target, url: safeHttpUrl(item.url), children });
    }
    return out;
  };
  return walk(Array.isArray(items) ? items : [], 0, '');
}

export interface OutlineRow {
  id: string;
  title: string;
  level: number;
  pageIndex: number | null;
  hasChildren: boolean;
  expanded: boolean;
}

/** The rows of the visible part of the tree, in reading order. An entry is collapsed when its id is in `collapsed`; everything starts expanded. */
export function flattenOutline(nodes: readonly OutlineNode[], collapsed: ReadonlySet<string> = new Set()): OutlineRow[] {
  const rows: OutlineRow[] = [];
  const walk = (list: readonly OutlineNode[]): void => {
    for (const node of list) {
      const expanded = !collapsed.has(node.id);
      rows.push({ id: node.id, title: node.title, level: node.level, pageIndex: node.pageIndex, hasChildren: node.children.length > 0, expanded });
      if (node.children.length > 0 && expanded) walk(node.children);
    }
  };
  walk(nodes);
  return rows;
}

/** The entry for the current page: the last row, in reading order, whose page is at or before it. */
export function outlineIdForPage(nodes: readonly OutlineNode[], pageIndex: number): string | null {
  let best: { id: string; page: number } | null = null;
  const walk = (list: readonly OutlineNode[]): void => {
    for (const node of list) {
      if (node.pageIndex !== null && node.pageIndex <= pageIndex && (best === null || node.pageIndex >= best.page)) best = { id: node.id, page: node.pageIndex };
      walk(node.children);
    }
  };
  walk(nodes);
  return (best as { id: string } | null)?.id ?? null;
}

// ---- The owner's annotations in the panel ------------------------------------------------------------------------------------------------------------

/** What the panel shows of one annotation (`setAnnotationMarkers`): the host builds these from the layer; the viewer only lists them and jumps to `pageIndex`. */
export interface AnnotationMarker {
  id: string;
  kind: AnnotationKind;
  /** 0-based. */
  pageIndex: number;
  /** A short line to show: the quoted text, the comment's first words, the text box's text. Empty for ink. */
  label: string;
  /** `#rrggbb` of the annotation, for a swatch; the panel never uses it as a text color. */
  color?: string;
}

export const MARKER_LIMITS = { maxMarkers: 5_000, maxLabelChars: 120 } as const;

/** Markers as the panel lists them: page order, then kind, then id; a bounded count and trimmed labels; malformed entries are dropped. */
export function normalizeMarkers(markers: readonly AnnotationMarker[], pageCount: number): AnnotationMarker[] {
  const out: AnnotationMarker[] = [];
  for (const m of markers) {
    if (out.length >= MARKER_LIMITS.maxMarkers) break;
    if (typeof m?.id !== 'string' || !Number.isInteger(m.pageIndex) || m.pageIndex < 0 || m.pageIndex >= pageCount) continue;
    out.push({ ...m, label: (typeof m.label === 'string' ? m.label : '').replace(/\s+/g, ' ').trim().slice(0, MARKER_LIMITS.maxLabelChars) });
  }
  return out.sort((a, b) => a.pageIndex - b.pageIndex || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
}

export interface MarkerGroup {
  pageIndex: number;
  markers: AnnotationMarker[];
}

/** The markers grouped by page, for a panel that shows "Page 3" headings. */
export function groupMarkersByPage(markers: readonly AnnotationMarker[]): MarkerGroup[] {
  const groups: MarkerGroup[] = [];
  for (const marker of markers) {
    const last = groups[groups.length - 1];
    if (last !== undefined && last.pageIndex === marker.pageIndex) last.markers.push(marker);
    else groups.push({ pageIndex: marker.pageIndex, markers: [marker] });
  }
  return groups;
}
