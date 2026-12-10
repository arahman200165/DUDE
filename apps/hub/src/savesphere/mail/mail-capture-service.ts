import { createHash } from 'node:crypto';
import { ATTACHMENTS_PER_ITEM_MAX, deriveCaptureKey, utf8ByteLength } from '@dude-devtools/savesphere';
import type { CaptureChannel, CaptureResult } from '@dude-devtools/savesphere';
import { NOTE_STATE_MAX_BYTES, buildDocFromBlocks } from '@dude-devtools/savesphere-doc/markdown-to-doc';
import type { Block } from '@dude-devtools/savesphere-doc/markdown-to-doc';
import type { BlobStore } from '../../blobs/blob-store.js';
import { sanitizeUploadMime, sanitizeUploadName } from '../../uploads/upload-service.js';
import { SYSTEM_ACTOR, SaveSphereError, auditEvent, commit, iso } from '../context.js';
import type { SaveSphereActor, SaveSphereContext } from '../context.js';
import type { AttachmentsService } from '../attachments-service.js';
import { planAppend } from '../capture/capture-body.js';
import type { DocStore } from '../docs/doc-store.js';
import type { ItemsService } from '../items-service.js';
import { SECTION_MODES, mailTitleOf, sectionBlocks } from './mail-section.js';
import type { AttachmentLine, SectionInput } from './mail-section.js';
import { MAIL_ATTACHMENT_MAX_BYTES, storableAttachmentFlags } from './mail-types.js';
import type { MailParseOutcome, ParsedMail } from './mail-types.js';
import { relatedMessageIds, syntheticMessageId, threadKeyOf } from './message-id.js';
import type { MailParser } from './mail-parser.js';

/**
 * The mail capture service (32-SS3, Milestone 905, PD-182, PD-184, PD-185, PD-192, PD-204): the ONE entry every mail channel (`mail-forward`, `gmail`, `graph-mail`, `imap`, `teams`) feeds with a parsed
 * message and its raw bytes. Nothing below knows about credentials, the sender allowlist or DKIM (Milestone 906 puts those in front of it): it is handed a message somebody has already decided to keep.
 *
 * **A thread is ONE note.** A message is grouped into its thread by `References` and `In-Reply-To` (`message-id.ts`). The first message creates a `note` (title = its subject without reply prefixes,
 * `source_meta` with the channel, the source id, the sender and the thread key, inbox reason `capture`); each later message APPENDS a section to that note (a heading with sender, date and subject,
 * then the body, then its attachments) and puts the note back in the inbox (`returnToInbox`, reason `capture`). A note in the trash is never appended to (a capture never resurfaces the trash): the
 * thread gets a fresh note and the map is repointed.
 *
 * **The body** is the HTML part through the allowlist converter (done in the mail worker, `mail-body.ts`), or the text part; the section is built under the PD-204 size rule (`mail-section.ts`): a body
 * the note cannot hold becomes a one-line stub, the message is still captured and its raw bytes are attached.
 *
 * **Attachments.** The raw `.eml` is stored once per message as an attachment of the note (`<subject>.eml`), and every mail attachment is stored as one too, within `MAIL_ATTACHMENT_MAX_BYTES`, 50 a message
 * and `ATTACHMENTS_PER_ITEM_MAX` a note; whatever is skipped is listed in the section with the reason. An inline `cid:` image is a link to its attachment (PD-182). Blobs are written to the blob store BEFORE
 * the transaction (content-addressed, so an abandoned one is garbage the collector removes); everything else is one transaction (`commit`): the section, the attachments, both mail tables, the event,
 * the receipt and the audit row commit together or not at all.
 *
 * **Dedupe and replay.** The Message-ID is the dedupe key (`mail_messages`). A message whose id is already in a LIVE note is not added again, whatever channel it came by: the note goes back into the inbox
 * with reason `duplicate` and the receipt is `seen-again` (PD-185). A redelivery of the same source (the same channel and source id) answers the FIRST receipt (`replay: true`) and changes nothing.
 * Mail text is never appended to a note a second time.
 *
 * **Audit** reuses the capture events: `savesphere.capture-received` (identifiers, sizes and counts only), `savesphere.capture-duplicate` and `savesphere.capture-refused` (a message the parser rejected:
 * a closed reason, the channel and the byte size; never an address, a subject or a body).
 */
export const MAIL_CAPTURE_CHANNELS = ['mail-forward', 'gmail', 'graph-mail', 'imap', 'teams'] as const satisfies readonly CaptureChannel[];
export type MailCaptureChannel = (typeof MAIL_CAPTURE_CHANNELS)[number];
export const isMailCaptureChannel = (value: unknown): value is MailCaptureChannel => typeof value === 'string' && (MAIL_CAPTURE_CHANNELS as readonly string[]).includes(value);

export interface MailCaptureRequest {
  parsed: ParsedMail;
  /** The raw RFC 822 bytes: stored as the message's `.eml`. */
  raw: Uint8Array;
  channel: MailCaptureChannel;
  /** The channel's own id for the message (a Gmail message id, a Graph id, an IMAP UID with its mailbox); defaults to the Message-ID. With the channel it makes the idempotency key. */
  sourceId?: string;
  /** The mailbox the message came from (the `save@` address, the Gmail account, the Graph connection); stored in `source_meta`. */
  account?: string;
  /** Default: the system actor. */
  actor?: SaveSphereActor;
  /** Scopes the idempotency memory to a credential (an ingest token passes its own id), like `CaptureCaller.receiptScope`. */
  receiptScope?: string;
}

export interface MailCaptureOutcome {
  result: CaptureResult;
  /** True when this source was answered before: a route answers 200 instead of 201. */
  replay: boolean;
  /** `new` (a note was created), `appended` (a section was added to the thread's note), `seen-again` (the Message-ID was already in a note) or `replay`. */
  thread: 'new' | 'appended' | 'seen-again' | 'replay';
  /** How many of the message's attachments were skipped (too large, too many, or the note was full). */
  skipped: number;
}

export type MailCaptureRawOutcome =
  | ({ ok: true } & MailCaptureOutcome)
  /** The parser refused or failed. `retryable: false` is an audited drop (never retried); `true` is a failure of the process and the caller may retry. */
  | { ok: false; reason: Exclude<MailParseOutcome, { ok: true }>['reason']; retryable: boolean };

export interface MailCaptureService {
  capture(request: MailCaptureRequest): Promise<MailCaptureOutcome>;
  /** Parses `raw` through the worker pool, then captures it; an unparseable, oversize, timed-out or out-of-memory message is audited and returned as a failure, never captured. Needs `parse`. */
  captureRaw(raw: Uint8Array, request: Omit<MailCaptureRequest, 'parsed' | 'raw'>): Promise<MailCaptureRawOutcome>;
}

export interface MailCaptureServiceDeps {
  items: Pick<ItemsService, 'createCaptured' | 'returnToInbox'>;
  attachments: Pick<AttachmentsService, 'addStoredBlob'>;
  docs: Pick<DocStore, 'importUpdates' | 'applyUpdate' | 'getState' | 'materializer' | 'flushEvents' | 'evict' | 'limits'>;
  blobs: Pick<BlobStore, 'put'>;
  /** The worker-pool parser (`createMailParser`); without it `captureRaw` is unavailable. */
  parse?: MailParser;
  /** Replaces the block-ID source (specs). */
  makeBlockId?: () => string;
  /** Spec seam: runs inside the transaction before it commits. */
  hooks?: { beforeCommit?: () => void };
}

interface StoredPart {
  role: 'eml' | 'attachment';
  name: string;
  mediaType: string;
  sha256: string;
  size: number;
  created: boolean;
}

type Dispatch = { thread: MailCaptureOutcome['thread']; result: CaptureResult; replay: boolean; skipped: number };

const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

function slugOf(subject: string): string {
  const slug = subject.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return slug.length > 0 ? slug : 'message';
}

export function createMailCaptureService(ctx: SaveSphereContext, deps: MailCaptureServiceDeps): MailCaptureService {
  const { db } = ctx;
  const stateLimit = (): number => Math.min(deps.docs.limits.stateBytes, NOTE_STATE_MAX_BYTES);

  const storedKey = (key: string, scope: string | undefined): string => (scope === undefined ? key : createHash('sha256').update(`${scope}:${key}`).digest('hex'));

  /** The live note of a message already captured, or undefined (a trashed note does not count: a capture never resurfaces the trash). */
  const liveMessageItem = (messageId: string): string | undefined => (db.prepare(
    'SELECT m.item_id AS id FROM mail_messages m JOIN items i ON i.id = m.item_id WHERE m.message_id = ? AND i.trashed_at IS NULL',
  ).get(messageId) as { id: string } | undefined)?.id;

  /** The thread a message joins: the LIVE note of any ancestor it names (a message already captured, root first, else a thread keyed by one of the ids), else a new thread keyed by the root. */
  function resolveThread(mail: ParsedMail, messageId: string): { key: string; itemId: string | null } {
    const ids = relatedMessageIds({ messageId, inReplyTo: mail.inReplyTo, references: mail.references });
    for (const id of ids) {
      const row = db.prepare(
        'SELECT m.thread_key AS key, m.item_id AS id FROM mail_messages m JOIN items i ON i.id = m.item_id WHERE m.message_id = ? AND i.trashed_at IS NULL',
      ).get(id) as { key: string; id: string } | undefined;
      if (row !== undefined) return { key: row.key, itemId: row.id };
    }
    for (const id of ids) {
      const row = db.prepare(
        'SELECT t.thread_key AS key, t.item_id AS id FROM mail_threads t JOIN items i ON i.id = t.item_id WHERE t.thread_key = ? AND i.trashed_at IS NULL',
      ).get(id) as { key: string; id: string } | undefined;
      if (row !== undefined) return { key: row.key, itemId: row.id };
    }
    return { key: threadKeyOf({ messageId, inReplyTo: mail.inReplyTo, references: mail.references }) ?? messageId, itemId: null };
  }

  const eventKind = (kind: 'captured' | 'seen-again', itemId: string, key: string, request: MailCaptureRequest, sourceId: string, at: number): void => {
    db.prepare('INSERT INTO capture_events(id, item_id, key, kind, channel, source, device_id, client_at, at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ctx.newId(), itemId, key, kind, request.channel, (request.account ?? sourceId).slice(0, 2048), null, request.parsed.date, iso(at));
  };
  const receipt = (itemId: string, key: string, channel: string, outcome: 'created' | 'seen-again', at: number): void => {
    db.prepare('INSERT INTO capture_receipts(key, item_id, channel, outcome, created_at) VALUES(?, ?, ?, ?, ?)').run(key, itemId, channel, outcome, iso(at));
  };

  /** A redelivery (a receipt for this key) or a message already in a live note (the dedupe); `undefined` when the message is new. Writes only on the dedupe path. */
  function settle(request: MailCaptureRequest, key: string, rawKey: string, messageId: string, sourceId: string, actor: SaveSphereActor): Dispatch | undefined {
    const seen = db.prepare('SELECT item_id, channel, outcome FROM capture_receipts WHERE key = ?').get(key) as { item_id: string; channel: string; outcome: 'created' | 'seen-again' } | undefined;
    if (seen !== undefined) {
      return { thread: 'replay', result: { itemId: seen.item_id, key: rawKey, channel: seen.channel as CaptureChannel, outcome: seen.outcome, duplicate: true }, replay: true, skipped: 0 };
    }
    const original = liveMessageItem(messageId);
    if (original === undefined) return undefined;
    const at = ctx.now();
    eventKind('seen-again', original, key, request, sourceId, at);
    deps.items.returnToInbox(original, 'duplicate', actor);
    receipt(original, key, request.channel, 'seen-again', at);
    auditEvent(ctx, {
      event: 'savesphere.capture-duplicate', actor, at, dedupeKey: `capture.duplicate:${key}`,
      detail: { itemId: original, channel: request.channel, via: 'message-id', appended: false, textBytes: 0 },
    });
    return { thread: 'seen-again', result: { itemId: original, key: rawKey, channel: request.channel, outcome: 'seen-again', duplicate: false }, replay: false, skipped: 0 };
  }

  async function storeBlobs(request: MailCaptureRequest, flags: boolean[]): Promise<Map<number | 'eml', StoredPart>> {
    const parts = new Map<number | 'eml', StoredPart>();
    const eml = await deps.blobs.put(request.raw);
    parts.set('eml', { role: 'eml', name: `${slugOf(request.parsed.subject)}.eml`, mediaType: 'message/rfc822', sha256: eml.sha256, size: eml.size, created: eml.created });
    for (const [index, attachment] of request.parsed.attachments.entries()) {
      if (flags[index] !== true) continue;
      const put = await deps.blobs.put(attachment.content, { expectedSha256: attachment.sha256 });
      const mediaType = sanitizeUploadMime(attachment.mimeType);
      parts.set(index, {
        role: 'attachment', name: sanitizeUploadName(attachment.filename ?? undefined) ?? `attachment-${index + 1}`,
        mediaType: typeof mediaType === 'string' ? mediaType : 'application/octet-stream', sha256: put.sha256, size: put.size, created: put.created,
      });
    }
    return parts;
  }

  function addPart(itemId: string, part: StoredPart, actor: SaveSphereActor): AttachmentLine | undefined {
    const held = Number((db.prepare('SELECT COUNT(*) AS n FROM attachments WHERE item_id = ?').get(itemId) as { n: number }).n);
    if (held >= ATTACHMENTS_PER_ITEM_MAX) return undefined;
    deps.attachments.addStoredBlob(itemId, { sha256: part.sha256, size: part.size, created: part.created, name: part.name, mediaType: part.mediaType, role: 'attachment' }, actor);
    return { stored: true, name: part.name, size: part.size, sha256: part.sha256 };
  }

  const sourceMetaOf = (request: MailCaptureRequest, messageId: string, threadKey: string, sourceId: string): Record<string, unknown> => ({
    channel: request.channel, sourceId, mail: true, messageId, threadKey,
    ...(request.account === undefined ? {} : { account: request.account }),
    ...(request.parsed.from === null ? {} : { from: request.parsed.from.address }),
  });

  function run(request: MailCaptureRequest, key: string, rawKey: string, messageId: string, sourceId: string, flags: boolean[], parts: Map<number | 'eml', StoredPart>, touched: Set<string>, appended: { value: boolean }): Dispatch {
    const actor = request.actor ?? SYSTEM_ACTOR;
    const settled = settle(request, key, rawKey, messageId, sourceId, actor);
    if (settled !== undefined) return settled;

    const at = ctx.now();
    const mail = request.parsed;
    const thread = resolveThread(mail, messageId);
    const isNew = thread.itemId === null;
    let itemId: string;
    if (thread.itemId === null) {
      itemId = deps.items.createCaptured({ type: 'note', title: mailTitleOf(mail.subject), inboxReason: 'capture', sourceMeta: sourceMetaOf(request, messageId, thread.key, sourceId) }, actor).id;
      touched.add(itemId);
    } else {
      itemId = thread.itemId;
    }

    // Attachments first: the section lists what was stored and what was not.
    const notes: string[] = [];
    const lines: AttachmentLine[] = [];
    let skipped = 0;
    const eml = addPart(itemId, parts.get('eml')!, actor);
    if (eml === undefined) notes.push('The original message could not be attached: this note already holds as many files as it may.');
    for (const [index, attachment] of mail.attachments.entries()) {
      const part = parts.get(index);
      const name = part?.name ?? sanitizeUploadName(attachment.filename ?? undefined) ?? `attachment-${index + 1}`;
      if (part === undefined) {
        skipped += 1;
        lines.push({ stored: false, name, size: attachment.size, reason: attachment.size > MAIL_ATTACHMENT_MAX_BYTES ? 'too-large' : 'too-many' });
        continue;
      }
      const line = addPart(itemId, part, actor);
      if (line === undefined) { skipped += 1; lines.push({ stored: false, name, size: part.size, reason: 'item-full' }); } else lines.push(line);
    }
    if (mail.htmlState === 'skipped' && mail.body.kind === 'plain') notes.push('The HTML version of this message was too complex to convert; its text version is shown.');

    const input: SectionInput = { mail, receivedAt: iso(at), attachments: lines, notes };
    const bodyBytes = mail.body.kind === 'empty' ? 0 : utf8ByteLength(mail.body.value);
    if (isNew) {
      let built: ReturnType<typeof buildDocFromBlocks> | undefined;
      for (const mode of SECTION_MODES) {
        const blocks = sectionBlocks(input, mode);
        if (blocks === null) continue;
        const attempt = buildDocFromBlocks(blocks, deps.makeBlockId === undefined ? {} : { makeId: deps.makeBlockId });
        attempt.doc.destroy();
        if (attempt.stateBytes <= stateLimit()) { built = attempt; break; }
      }
      if (built === undefined) throw new SaveSphereError('limit-exceeded', 'The message is too large to save as a note.');
      deps.docs.importUpdates(itemId, built.updates, at);
      deps.docs.materializer.run(itemId);
    } else {
      touched.add(itemId);
      const state = deps.docs.getState(itemId).state;
      for (const mode of SECTION_MODES) {
        const blocks: Block[] | null = sectionBlocks(input, mode);
        if (blocks === null) continue;
        const updates = planAppend(state, blocks, deps.makeBlockId, stateLimit());
        if (updates === null) continue;
        for (const update of updates) deps.docs.applyUpdate(itemId, update, null);
        appended.value = true;
        deps.docs.materializer.run(itemId);
        break;
      }
      // A note already at its ceiling still records the message (the raw bytes are attached and the mail tables know it); only its section is not added.
      deps.items.returnToInbox(itemId, 'capture', actor);
    }

    db.prepare(
      `INSERT INTO mail_threads(thread_key, item_id, last_message_id, updated_at) VALUES(?, ?, ?, ?)
       ON CONFLICT(thread_key) DO UPDATE SET item_id = excluded.item_id, last_message_id = excluded.last_message_id, updated_at = excluded.updated_at`,
    ).run(thread.key, itemId, messageId, iso(at));
    db.prepare(
      `INSERT INTO mail_messages(message_id, thread_key, item_id, created_at) VALUES(?, ?, ?, ?)
       ON CONFLICT(message_id) DO UPDATE SET thread_key = excluded.thread_key, item_id = excluded.item_id, created_at = excluded.created_at`,
    ).run(messageId, thread.key, itemId, iso(at));
    eventKind('captured', itemId, key, request, sourceId, at);
    receipt(itemId, key, request.channel, 'created', at);
    auditEvent(ctx, {
      event: 'savesphere.capture-received', actor, at, dedupeKey: `capture.received:${key}`,
      detail: { itemId, channel: request.channel, type: 'note', files: lines.filter((line) => line.stored).length + (eml === undefined ? 0 : 1), textBytes: bodyBytes, thread: isNew ? 'new' : 'appended', skipped },
    });
    deps.hooks?.beforeCommit?.();
    return { thread: isNew ? 'new' : 'appended', result: { itemId, key: rawKey, channel: request.channel, outcome: 'created', duplicate: false }, replay: false, skipped };
  }

  function auditRefusal(channel: string, reason: string, size: number): void {
    try {
      commit(ctx, () => {
        const at = ctx.now();
        auditEvent(ctx, {
          event: 'savesphere.capture-refused', outcome: 'denied', actor: SYSTEM_ACTOR, at, dedupeKey: `capture.refused:${ctx.newId()}`,
          detail: { channel, reason, bytes: size },
        });
      });
    } catch { /* auditing a refusal never changes the answer */ }
  }

  async function capture(request: MailCaptureRequest): Promise<MailCaptureOutcome> {
    if (!isMailCaptureChannel(request.channel)) throw new SaveSphereError('invalid', 'The mail channel is not valid.');
    if (!(request.raw instanceof Uint8Array) || request.raw.byteLength === 0) throw new SaveSphereError('invalid', 'The message is empty.');
    const messageId = request.parsed.messageId ?? syntheticMessageId(request.raw);
    const sourceId = request.sourceId ?? messageId;
    if (sourceId.length === 0 || sourceId.length > 512) throw new SaveSphereError('invalid', 'The source id is not valid.');
    const rawKey = deriveCaptureKey(request.channel, sourceId, (bytes) => sha256Hex(bytes));
    const key = storedKey(rawKey, request.receiptScope);
    const actor = request.actor ?? SYSTEM_ACTOR;

    const done = (dispatch: Dispatch): MailCaptureOutcome => ({ result: dispatch.result, replay: dispatch.replay, thread: dispatch.thread, skipped: dispatch.skipped });

    // A redelivery or an already-captured Message-ID needs no blobs: answer it without writing any.
    const early = commit(ctx, () => settle(request, key, rawKey, messageId, sourceId, actor));
    if (early !== undefined) return done(early);

    const flags = storableAttachmentFlags(request.parsed.attachments);
    const parts = await storeBlobs(request, flags);
    const touched = new Set<string>();
    const appended = { value: false };
    try {
      const outcome = commit(ctx, () => run(request, key, rawKey, messageId, sourceId, flags, parts, touched, appended));
      if (appended.value) deps.docs.flushEvents();
      return done(outcome);
    } catch (error) {
      for (const id of touched) deps.docs.evict(id);
      throw error;
    }
  }

  return {
    capture,
    async captureRaw(raw, request) {
      if (deps.parse === undefined) throw new SaveSphereError('invalid', 'Mail parsing is not set up.');
      const outcome = await deps.parse(raw);
      if (!outcome.ok) {
        if (!outcome.retryable) auditRefusal(request.channel, outcome.reason, raw.byteLength);
        return { ok: false, reason: outcome.reason, retryable: outcome.retryable };
      }
      return { ok: true, ...(await capture({ ...request, parsed: outcome.mail, raw })) };
    },
  };
}
