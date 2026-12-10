import type { SaveSphereBookmark, SaveSphereBookmarkSnapshot, SaveSphereBookmarkView } from '@dude-devtools/contracts/hub';
import type { BlobStore } from '../../blobs/blob-store.js';
import type { SaveSphereContext } from '../context.js';
import { READABLE_ARTIFACT_KIND, READABLE_PROCESSOR, SNAPSHOT_MARKDOWN_MAX_BYTES } from '../processing/readable-text-service.js';

/**
 * What the bookmark view reads (32-SS3, Milestone 899, PD-190): the bookmark row plus the TEXT of its newest readable-text snapshot (the derived artifact, a Markdown file with a short
 * JSON-quoted front matter, `readable-text-service.ts`). The front matter is parsed here so the client gets the Markdown body and a few facts; nothing is ever HTML. A snapshot that cannot be read
 * back (the blob was lost) is reported as no snapshot with the closed code `unavailable`, never as an error: the rest of the bookmark is still worth showing.
 */
interface ArtifactRow {
  state: 'ok' | 'failed';
  error: string | null;
  output_sha256: string | null;
}

const MAX_READ_BYTES = SNAPSHOT_MARKDOWN_MAX_BYTES + 128 * 1024;

async function readAll(blobs: Pick<BlobStore, 'open'>, sha256: string): Promise<string | null> {
  try {
    const stream = await blobs.open(sha256);
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of stream) {
      const buffer = Buffer.from(chunk as Uint8Array);
      total += buffer.length;
      if (total > MAX_READ_BYTES) { stream.destroy(); return null; }
      chunks.push(buffer);
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch {
    return null;
  }
}

const unquote = (value: string): string | null => {
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === 'string' ? parsed : null;
  } catch {
    return null;
  }
};

/** Splits a snapshot file into its front-matter facts and the Markdown body. Exported for the spec. */
export function parseSnapshotFile(file: string): SaveSphereBookmarkSnapshot {
  const facts = new Map<string, string>();
  let body = file;
  let truncated = false;
  if (file.startsWith('---\n')) {
    const end = file.indexOf('\n---\n', 4);
    if (end !== -1) {
      for (const line of file.slice(4, end).split('\n')) {
        const colon = line.indexOf(':');
        if (colon === -1) continue;
        const key = line.slice(0, colon).trim();
        const value = line.slice(colon + 1).trim();
        if (key === 'truncated') truncated = value === 'true';
        else facts.set(key, unquote(value) ?? '');
      }
      body = file.slice(end + 5).replace(/^\n+/, '');
    }
  }
  const fact = (key: string): string | null => {
    const value = facts.get(key);
    return value === undefined || value === '' ? null : value.slice(0, 1000);
  };
  return { markdown: body, truncated, snapshotAt: fact('snapshotAt')?.slice(0, 40) ?? null, title: fact('title'), byline: fact('byline'), siteName: fact('site') };
}

export async function readBookmarkView(ctx: SaveSphereContext, blobs: Pick<BlobStore, 'open'>, bookmark: SaveSphereBookmark): Promise<SaveSphereBookmarkView> {
  const row = ctx.db.prepare(
    `SELECT state, error, output_sha256 FROM derived_artifacts WHERE item_id = ? AND processor = ? AND kind = ? ORDER BY (state = 'ok') DESC, created_at DESC, id DESC LIMIT 1`,
  ).get(bookmark.itemId, READABLE_PROCESSOR, READABLE_ARTIFACT_KIND) as ArtifactRow | undefined;
  if (row === undefined) return { bookmark, snapshot: null, snapshotError: null };
  if (row.state !== 'ok' || row.output_sha256 === null) return { bookmark, snapshot: null, snapshotError: row.error ?? 'failed' };
  const file = await readAll(blobs, row.output_sha256);
  if (file === null) return { bookmark, snapshot: null, snapshotError: 'unavailable' };
  return { bookmark, snapshot: parseSnapshotFile(file), snapshotError: null };
}
