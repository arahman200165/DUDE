import { CAPTURE_LIMITS, classifyCaptureInput, cleanCaptureText } from './savesphere-capture';
import { safeExternalUrl } from './savesphere-bookmark';

/** At most this many links from one dropped list become bookmarks. */
export const DROP_URL_MAX = 20;

/** What one drop is read as: a capture each (one file item per file, one bookmark per link, one note for text). */
export type DropItem =
  | { readonly kind: 'file'; readonly file: File }
  | { readonly kind: 'url'; readonly url: string }
  | { readonly kind: 'text'; readonly text: string };

export interface DropPayload {
  readonly files: readonly File[];
  /** `text/uri-list`. */
  readonly uriList: string;
  /** `text/plain`. */
  readonly text: string;
  /** Dropped folders (a folder has no bytes to upload), counted by the caller from the drop's entries. */
  readonly directories?: number;
}

export interface DropPlan {
  readonly items: readonly DropItem[];
  /** Folders, files over the 50-file limit and links over the link limit that were not taken. */
  readonly skipped: number;
}

/** `true` when a drag carries something this destination takes (files, a link or text); a drag of anything else is left to the browser. */
export const isCaptureDrag = (types: readonly string[] | DOMStringList | null | undefined): boolean => {
  if (types === null || types === undefined) return false;
  const list = Array.from(types as ArrayLike<string>);
  return list.includes('Files') || list.includes('text/uri-list') || list.includes('text/plain');
};

/**
 * Reads a drop. Files win (dragging an image out of a web page carries both the file and its address, and the file is what was meant); otherwise each http(s) line of a `text/uri-list` is a
 * bookmark (comments and other schemes are ignored, repeats once); otherwise the text is one note, or one bookmark when it is nothing but a link. Nothing is read as HTML.
 */
export function planDrop(payload: DropPayload): DropPlan {
  const directories = payload.directories ?? 0;
  if (payload.files.length > 0) {
    const files = payload.files.slice(0, CAPTURE_LIMITS.files);
    return { items: files.map((file) => ({ kind: 'file' as const, file })), skipped: directories + payload.files.length - files.length };
  }
  const links: string[] = [];
  for (const line of cleanCaptureText(payload.uriList).split('\n')) {
    const candidate = line.trim();
    if (candidate === '' || candidate.startsWith('#')) continue;
    if (safeExternalUrl(candidate) !== null && !links.includes(candidate)) links.push(candidate);
  }
  if (links.length > 0) {
    const kept = links.slice(0, DROP_URL_MAX);
    return { items: kept.map((url) => ({ kind: 'url' as const, url })), skipped: directories + links.length - kept.length };
  }
  const input = classifyCaptureInput(payload.text);
  if (input.url !== undefined) return { items: [{ kind: 'url', url: input.url }], skipped: directories };
  if (input.text !== undefined) return { items: [{ kind: 'text', text: input.text }], skipped: directories };
  return { items: [], skipped: directories };
}
