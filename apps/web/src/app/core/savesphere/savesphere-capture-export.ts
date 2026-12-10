import type { QueuedCaptureContent } from './savesphere-capture-queue';

/**
 * "Export as a file" of the unsent capture queue (32-SS3, Milestone 900 part B; PD-187). One ZIP, written with the dependency the app already has (`fflate`, loaded on demand so the sign-out
 * flow costs nothing until the owner exports), files STORED (no compression: they are usually already compressed and 100 MiB must not stall the tab):
 *
 * - `captures.json`: `{ format: 'dude-devtools-savesphere-capture-export', version: 1, exportedAt, encrypted: false, captures: [...] }`. A capture is `{ index, idempotencyKey, channel, capturedAt, title?, text?, url?,
 *   remark?, files: [{ name, type, size, lastModified, path | null }] }`. `path` is the entry inside the ZIP, or null when the file could not be opened (the file is then missing from the export and the
 *   owner is told how many).
 * - `files/<capture index>-<file index>-<safe name>`: the file bytes. File names are reduced to `[A-Za-z0-9._-]` so nothing in them can name another path.
 *
 * It carries no credential, no token, no owner id or hash and no Hub address: only what the owner captured. The file is NOT encrypted (the prompt says so in words). Nothing here reads the queue or
 * the page: the caller passes the unsealed content, and downloading is the caller's (`downloadFile`).
 */
export const CAPTURE_EXPORT_FORMAT = 'dude-devtools-savesphere-capture-export';
export const CAPTURE_EXPORT_VERSION = 1;

export interface CaptureExportFile {
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly lastModified: number;
  readonly path: string | null;
}

export interface CaptureExportEntry {
  readonly index: number;
  readonly idempotencyKey: string;
  readonly channel: string;
  readonly capturedAt: string;
  readonly title?: string;
  readonly text?: string;
  readonly url?: string;
  readonly remark?: string;
  readonly files: readonly CaptureExportFile[];
}

export interface CaptureExportManifest {
  readonly format: typeof CAPTURE_EXPORT_FORMAT;
  readonly version: typeof CAPTURE_EXPORT_VERSION;
  readonly exportedAt: string;
  readonly encrypted: false;
  readonly captures: readonly CaptureExportEntry[];
}

export interface CaptureExportResult {
  readonly fileName: string;
  readonly bytes: Uint8Array;
  readonly captures: number;
  /** Files whose bytes could not be read (they are listed in the manifest with `path: null`). */
  readonly missingFiles: number;
}

/** `[A-Za-z0-9._-]` only, never empty, never starting with a dot, at most 80 characters. */
export function safeExportName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '_').slice(0, 80);
  return cleaned === '' ? 'file' : cleaned;
}

export function captureExportFileName(now: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `savesphere-unsent-captures-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}.zip`;
}

const pad4 = (value: number): string => String(value + 1).padStart(4, '0');

/** Builds the manifest and the ZIP entries, pure over the unsealed content. */
export async function buildCaptureExport(contents: readonly QueuedCaptureContent[], now: Date = new Date()): Promise<CaptureExportResult> {
  const entries: Record<string, Uint8Array> = {};
  let missingFiles = 0;
  const captures: CaptureExportEntry[] = [];
  for (const [index, content] of contents.entries()) {
    const files: CaptureExportFile[] = [];
    for (const [fileIndex, file] of content.files.entries()) {
      let path: string | null = null;
      if (file.file !== null) {
        path = `files/${pad4(index)}-${fileIndex + 1}-${safeExportName(file.name)}`;
        entries[path] = new Uint8Array(await file.file.arrayBuffer());
      } else {
        missingFiles += 1;
      }
      files.push({ name: file.name, type: file.type, size: file.size, lastModified: file.lastModified, path });
    }
    const { draft } = content;
    captures.push({
      index: index + 1,
      idempotencyKey: draft.idempotencyKey,
      channel: draft.channel,
      capturedAt: draft.clientAt,
      ...(draft.title === undefined ? {} : { title: draft.title }),
      ...(draft.text === undefined ? {} : { text: draft.text }),
      ...(draft.url === undefined ? {} : { url: draft.url }),
      ...(draft.remark === undefined ? {} : { remark: draft.remark }),
      files,
    });
  }
  const manifest: CaptureExportManifest = { format: CAPTURE_EXPORT_FORMAT, version: CAPTURE_EXPORT_VERSION, exportedAt: now.toISOString(), encrypted: false, captures };
  const { strToU8, zipSync } = await import('fflate');
  const zipped = zipSync({
    'captures.json': [strToU8(JSON.stringify(manifest, null, 2)), { level: 0 }],
    ...Object.fromEntries(Object.entries(entries).map(([path, bytes]) => [path, [bytes, { level: 0 }] as [Uint8Array, { level: 0 }]])),
  });
  return { fileName: captureExportFileName(now), bytes: zipped, captures: captures.length, missingFiles };
}
