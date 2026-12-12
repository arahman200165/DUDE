import { IMAGE_HEADER_BYTES } from '@dude-devtools/savesphere/image-file';

/**
 * The pending pages of a scan added to a note (32-SS4, Milestone 981, PD-228). "Add to this note" places each page in the document at once as an `image` node keyed by the page's SHA-256 and
 * then uploads the page as an attachment; when the phone cannot reach the Hub the page stays on this phone, in the scan's private directory, with a `pending.json` that says what is left. The
 * picture shows its alt text until the attachment row syncs (the Milestone 972 behaviour), which is the "pending image". Any pass that can reach the Hub finishes the upload and deletes the page.
 *
 * Pure: the manifest, its checks and the ports. The files are `<filesDir>/savesphere-scan/<scanId>/{page-NNN.jpg, scan.pdf, pending.json}` (`pending-fs.ts` is the one adapter).
 */
export const PENDING_FILE = 'pending.json';
export const PENDING_VERSION = 1;
const SCAN_ID = /^[0-9a-f]{32}$/;
const PAGE_FILE = /^page-\d{3}\.jpg$/;
const SHA256 = /^[0-9a-f]{64}$/;
const ITEM_ID = /^[A-Za-z0-9_-]{8,128}$/;
/** A scan directory with no manifest is a leftover of a scan nobody saved; the sweep removes it after a day. */
export const ABANDONED_SCAN_AGE_MS = 24 * 60 * 60 * 1000;

export type PendingPageState = 'waiting' | 'uploaded' | 'refused';
export interface PendingPage {
  readonly file: string;
  readonly name: string;
  readonly size: number;
  readonly sha256: string;
  readonly alt: string;
  readonly state: PendingPageState;
}
export interface PendingManifest {
  readonly version: typeof PENDING_VERSION;
  readonly itemId: string;
  readonly createdAt: number;
  readonly pages: readonly PendingPage[];
}

export const isScanId = (value: unknown): value is string => typeof value === 'string' && SCAN_ID.test(value);

export function serializeManifest(manifest: PendingManifest): string {
  return JSON.stringify(manifest);
}

/** The manifest from its text, or null for anything that is not exactly one: a hand-edited or damaged file never directs an upload. */
export function parseManifest(text: string | null): PendingManifest | null {
  if (text === null || text.length > 256 * 1024) return null;
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return null; }
  if (typeof raw !== 'object' || raw === null) return null;
  const { version, itemId, createdAt, pages } = raw as Record<string, unknown>;
  if (version !== PENDING_VERSION || typeof itemId !== 'string' || !ITEM_ID.test(itemId) || typeof createdAt !== 'number' || !Number.isFinite(createdAt) || !Array.isArray(pages) || pages.length === 0 || pages.length > 20) return null;
  const parsed: PendingPage[] = [];
  const seen = new Set<string>();
  for (const page of pages as unknown[]) {
    if (typeof page !== 'object' || page === null) return null;
    const { file, name, size, sha256, alt, state } = page as Record<string, unknown>;
    if (typeof file !== 'string' || !PAGE_FILE.test(file) || typeof name !== 'string' || name === '' || name.length > 255 || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1
      || typeof sha256 !== 'string' || !SHA256.test(sha256) || typeof alt !== 'string' || alt.length > 200 || (state !== 'waiting' && state !== 'uploaded' && state !== 'refused')) return null;
    // One entry per file: a doubled entry would upload (and attach) the same page twice.
    if (seen.has(file)) return null;
    seen.add(file);
    parsed.push({ file, name, size, sha256, alt, state });
  }
  return { version: PENDING_VERSION, itemId, createdAt, pages: parsed };
}

export const pendingCount = (manifest: PendingManifest): number => manifest.pages.filter(page => page.state === 'waiting').length;

/** The file layer of the scans: pure code runs over this port, a node spec over an in-memory fake, and `pending-fs.ts` is the `expo-file-system` adapter. Names are scan IDs and the files in them. */
export interface ScanFs {
  /** The scan directories that exist (valid IDs only). */
  list(): Promise<string[]>;
  readManifest(scanId: string): Promise<string | null>;
  /** Replaces the manifest (a temp file and a rename on the real adapter). */
  writeManifest(scanId: string, text: string): Promise<void>;
  /** Removes one scan directory and everything in it. */
  removeScan(scanId: string): Promise<void>;
  removeFile(scanId: string, file: string): Promise<void>;
  /** Milliseconds since the directory was last changed, or null when it is gone. */
  ageMs(scanId: string): Promise<number | null>;
  /** The `file://` URI of a file of a scan. */
  uriOf(scanId: string, file: string): Promise<string>;
  size(uri: string): Promise<number | null>;
  /** The first `length` bytes of a file (an image's header). */
  head(uri: string, length: number): Promise<Uint8Array>;
  /** The SHA-256 (lower-case hex) of a whole file of at most 32 MiB, natively; null when it cannot be hashed. */
  sha256(uri: string, size: number): Promise<string | null>;
}
export const HEAD_BYTES = IMAGE_HEADER_BYTES;
