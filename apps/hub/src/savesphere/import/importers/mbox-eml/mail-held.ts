import type { SaveSphereContext } from '../../../context.js';

/**
 * Aligns an imported mail thread with the mail pipeline's own dedupe (32-SS3, Milestone 915, PD-192, PD-197). The mail pipeline keeps `mail_messages` (Message-ID -> thread -> note) and never adds a Message-ID
 * that a LIVE note already holds (`MailCaptureService.settle`). An import stages a whole thread as one note, so the equivalent rule is: when EVERY Message-ID of a staged thread is already held by ONE live
 * note, the import adopts that note (nothing is written, `import_sources` points at it, so a later re-run is a plain skip) instead of creating a second copy. A thread with a message the library does not hold
 * yet is created as its own note, whole: the import never merges into a note the pipeline built, and the pipeline never learns about an imported note (a message that arrives later is not matched against it).
 * The staged item names its Message-IDs in `source_meta.messageIds` (flat, like the pipeline's own `source_meta`: `mail`, `messageId`, `threadKey`, `from`) (omitted when the thread has too many for the 16 KiB `source_meta` bound, which turns the adoption off for that thread).
 */
export const MAIL_IMPORT_KIND = 'mbox-eml';

export function heldMailThread(db: SaveSphereContext['db'], sourceMeta: Record<string, unknown> | null): string | undefined {
  if (sourceMeta?.['mail'] !== true) return undefined;
  const ids = sourceMeta['messageIds'];
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id): id is string => typeof id === 'string')) return undefined;
  let held: string | undefined;
  const select = db.prepare('SELECT m.item_id AS id FROM mail_messages m JOIN items i ON i.id = m.item_id WHERE m.message_id = ? AND i.trashed_at IS NULL');
  for (const id of ids) {
    const row = select.get(id) as { id: string } | undefined;
    if (row === undefined || (held !== undefined && row.id !== held)) return undefined;
    held = row.id;
  }
  return held;
}
