import { createHash } from 'node:crypto';
import { zipSync } from 'fflate';
import { noteStateToMarkdown } from '@dude-devtools/savesphere-doc';
import { openCaptureFixture } from '../../capture/capture-fixture.js';
import { createImportRunService } from '../import-run-service.js';
import type { ImportRunPrincipal, ImportRunService } from '../import-run-service.js';
import { inProcessImportWorkers } from '../import-run-fixture.js';
import type { ShortLinkDeps } from '../import-short-links.js';
import { createImporterRegistry } from '../importer-registry.js';
import type { EnqueueInput } from '../../../queue/job-queue.js';
import type { WorkerRunner } from '../../../workers/worker-pool.js';
import type { ImporterRegistry } from '../importer-registry.js';
import { PRODUCTION_IMPORTERS } from '../importers.js';
import { samsungNotesZip } from './samsung-notes/samsung-fixtures.js';
import { instagramZip, tiktokJson } from './social-fixtures.js';
import { editOneNote, onenoteSnapshotZip, populateOneNote, teamsExportJson } from '../graph/graph-fixtures.js';
import type { FakeGraph } from '../../mail/graph/fake-graph.js';
import { PNG_BYTES as MAIL_PNG, multipartMessage, textMessage, htmlMessage } from '../../mail/mail-fixtures.js';

/**
 * Spec kit for the real importers (32-SS3, Milestone 914): synthetic archives for each importer, in a shape the generic Track C suite (Milestone 922) can loop over, and a small "world" that runs one
 * through the real pipeline (stage, parse, preview, commit) on a real `savesphere.db`. Spec support only: production code never imports this file. Every document here is invented; nothing in it comes from a
 * real export.
 *
 * `IMPORTER_FIXTURES` lists one entry per fixture-covered importer: `kind`, the upload `fileName`, `build()` (the archive bytes), `buildChanged()` (the same source after the owner edited ONE note, for the idempotent
 * re-run) and `expected` (what the preview and the commit must say about `build()`). Importers added by Milestones 915 to 918 append their own entry.
 */
export const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
export const PDF_BYTES = Buffer.from('%PDF-1.4\n% synthetic\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8');
export const md5 = (bytes: Uint8Array): string => createHash('md5').update(bytes).digest('hex');
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

export interface FixtureExpectation {
  items: number;
  notes: number;
  bookmarks: number;
  files: number;
  attachments: number;
  /** The warning codes the parse raises, sorted. */
  warnings: string[];
  /** Collections the commit creates under the run's collection (their names), sorted. */
  collections: string[];
}

export interface ImporterFixture {
  kind: string;
  fileName: string;
  build(): Uint8Array;
  buildChanged(): Uint8Array;
  expected: FixtureExpectation;
  /**
   * Set for a source that is read through Microsoft Graph instead of an upload (OneNote, Milestone 918): `populate` fills the Milestone 908 fake Graph server with the same invented content (`changed`: after the
   * owner edited ONE page), and `build()` is the SNAPSHOT the fetch hands to the parse, for a direct parse. Milestone 922's loop runs such a fixture with `graphRig()` (`graph/graph-fixtures.ts`): link, `runToPreview`,
   * `commitRun`, and the same `expected`, instead of `world.previewed(kind, bytes)`.
   */
  graph?: { account: 'work' | 'personal'; populate(fake: FakeGraph, changed?: boolean): void; /** The owner edits ONE page after the first import (Milestone 922's changed re-run; the same edit as `populate(fake, true)` but on an already populated server). */ edit?(fake: FakeGraph): void };
}

// ---- Evernote ENEX --------------------------------------------------------------------------------------------------------------------------------------

export interface EnexNoteInput {
  title?: string;
  created?: string;
  updated?: string;
  guid?: string;
  tags?: string[];
  attributes?: Record<string, string>;
  /** The ENML inside `<en-note>`. */
  enml?: string;
  resources?: Array<{ data: Uint8Array; mime: string; fileName?: string; encoded?: string }>;
  /** Raw text instead of the generated `<content>` element. */
  rawContent?: string;
}

const xmlText = (value: string): string => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function enexNote(note: EnexNoteInput): string {
  const lines: string[] = ['<note>'];
  if (note.title !== undefined) lines.push(`<title>${xmlText(note.title)}</title>`);
  if (note.guid !== undefined) lines.push(`<guid>${xmlText(note.guid)}</guid>`);
  if (note.created !== undefined) lines.push(`<created>${note.created}</created>`);
  if (note.updated !== undefined) lines.push(`<updated>${note.updated}</updated>`);
  for (const tag of note.tags ?? []) lines.push(`<tag>${xmlText(tag)}</tag>`);
  if (note.attributes !== undefined) lines.push(`<note-attributes>${Object.entries(note.attributes).map(([k, v]) => `<${k}>${xmlText(v)}</${k}>`).join('')}</note-attributes>`);
  if (note.rawContent !== undefined) lines.push(note.rawContent);
  else if (note.enml !== undefined) lines.push(`<content><![CDATA[<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n<!DOCTYPE en-note SYSTEM "http://xml.evernote.com/pub/enml2.dtd">\n<en-note>${note.enml}</en-note>]]></content>`);
  for (const resource of note.resources ?? []) {
    const base64 = resource.encoded ?? Buffer.from(resource.data).toString('base64').replace(/(.{76})/g, '$1\n');
    lines.push(`<resource><data encoding="base64">${base64}</data><mime>${resource.mime}</mime><width>1</width><height>1</height><recognition><![CDATA[<recoIndex/>]]></recognition>${resource.fileName === undefined ? '' : `<resource-attributes><file-name>${xmlText(resource.fileName)}</file-name></resource-attributes>`}</resource>`);
  }
  lines.push('</note>');
  return lines.join('\n');
}

export const enexFile = (notes: readonly string[], doctype = '<!DOCTYPE en-export SYSTEM "http://xml.evernote.com/pub/evernote-export4.dtd">'): string =>
  `<?xml version="1.0" encoding="UTF-8"?>\n${doctype}\n<en-export export-date="20240301T120000Z" application="Evernote" version="10.0">\n${notes.join('\n')}\n</en-export>\n`;

export function enexFixtureNotes(edited = false): string[] {
  return [
    enexNote({
      title: 'Shopping & errands', created: '20240131T101500Z', updated: '20240201T080000Z', tags: ['errands', 'Home Life'], attributes: { author: 'Pat Example', 'source-url': 'https://example.test/list' },
      enml: `<div>Buy <b>milk</b> and <a href="https://example.test/eggs">eggs</a>${edited ? ' and bread' : ''}.</div><div><en-todo checked="true"/>Call the bank</div><div><en-todo/>Pick up parcel</div><div><en-media hash="${md5(PNG_1X1)}" type="image/png"/></div>`,
      resources: [{ data: PNG_1X1, mime: 'image/png', fileName: 'receipt.png' }],
    }),
    enexNote({ title: 'Vault', created: '20240202T000000Z', enml: '<div>Secret: <en-crypt hint="pet" cipher="RC2" length="128">QUJDREVGRw==</en-crypt></div>' }),
    enexNote({
      title: 'Manual', created: '20240203T000000Z', enml: '<div>See the attached manual.&nbsp;Thanks</div><ul><li>one</li><li>two</li></ul><div><en-media hash="deadbeefdeadbeefdeadbeefdeadbeef" type="image/png"/></div>',
      resources: [{ data: PDF_BYTES, mime: 'text/html', fileName: 'manual' }],
    }),
  ];
}

// ---- Netscape bookmarks ---------------------------------------------------------------------------------------------------------------------------------

export function bookmarksHtml(edited = false): string {
  return `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<!-- This is an automatically generated file. -->
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE>
<H1>Bookmarks</H1>
<DL><p>
  <DT><H3 ADD_DATE="1700000000" PERSONAL_TOOLBAR_FOLDER="true">Bookmarks bar</H3>
  <DL><p>
    <DT><H3>Dev &amp; Tools</H3>
    <DL><p>
      <DT><A HREF="https://example.test/docs?utm_source=newsletter&amp;page=2" ADD_DATE="1700000100" LAST_MODIFIED="1700000200" TAGS="docs, reference" ICON="data:image/png;base64,AAAA">Example <b>docs</b> &amp; guides</A>
      <DD>The reference documentation.
      <DT><A HREF="https://example.test/second" ADD_DATE="1700000300">${edited ? 'Second page (renamed)' : 'Second page'}</A>
    </DL><p>
    <DT><A HREF="javascript:alert(1)">Bookmarklet</A>
  </DL><p>
  <DT><H3>Other bookmarks</H3>
  <DL><p>
    <DT><A HREF="HTTPS://EXAMPLE.TEST:443/docs?page=2#section" ADD_DATE="1700000400">Same page again</A>
    <DT><A HREF="https://other.example.test/">   </A>
  </DL><p>
</DL><p>
`;
}

// ---- Folders and Markdown -------------------------------------------------------------------------------------------------------------------------------

export function folderFiles(edited = false): Record<string, Uint8Array> {
  return {
    'notes/Alpha.md': utf8(`---
title: Alpha note
tags: [project, "two words"]
aliases:
  - Alef
date: 2024-01-05
---
# Alpha

See [[Beta]] and [[Beta#Heading|the beta note]] and [the other](../Beta.md) and [[Nowhere]].

A line with an anchor-looking suffix ^abc123

![diagram](../img/pic.png)

[the spec](../docs/spec.pdf)

\`\`\`
[[Beta]] stays in code
\`\`\`

Inline \`[[Beta]]\` stays too. A [site](https://example.test/x) and a [climb](../../../../etc/passwd).${edited ? '\n\nAn added paragraph.' : ''}
`),
    'Beta.md': utf8('# Beta\n\nBeta body links back to [[Alpha note]].\n'),
    'notes/Gamma.txt': utf8('Gamma plain text\n\nsecond paragraph with [[Beta]] left alone\n'),
    'img/pic.png': PNG_1X1,
    'docs/spec.pdf': PDF_BYTES,
    'docs/loose.pdf': Buffer.concat([PDF_BYTES, utf8('loose')]),
    '.obsidian/app.json': utf8('{"junk":true}'),
    '.DS_Store': utf8('junk'),
  };
}

// ---- mbox and eml ---------------------------------------------------------------------------------------------------------------------------------------

/** An mbox file (mboxrd) of raw messages: a `From ` separator before each, a blank line after each, body lines that start with `From ` (or `>From `) escaped with one more `>`. */
export function mboxOf(messages: readonly Uint8Array[], separatorDate = 'Tue Dec  8 10:00:00 2026'): Uint8Array {
  const parts = messages.map((raw) => {
    const text = Buffer.from(raw).toString('utf8').replace(/^(>*From )/gm, '>$1');
    return `From sender@example.test ${separatorDate}\n${text}\n`;
  });
  return utf8(parts.join(''));
}

/** The synthetic mailbox of the fixture: a three-message thread (with an inline-escaped body line and an attachment), a single HTML message, a message without a Message-ID, and a repeat of the first message. */
export function mailFixtureMessages(edited = false): Uint8Array[] {
  const root = textMessage('Hello team,\n\nFrom the desk of Alice: the plan is attached.\n\n- one\n- two', { messageId: '<a1@example.test>', subject: 'Project plan', date: 'Mon, 04 Mar 2024 09:00:00 +0000' });
  const reply = multipartMessage({
    text: 'Thanks, see the picture.', html: '<p>Thanks, <b>see</b> the picture.</p>', files: [{ name: 'plan.png', type: 'image/png', bytes: MAIL_PNG }],
    fields: { messageId: '<a2@example.test>', inReplyTo: '<a1@example.test>', references: '<a1@example.test>', subject: 'Re: Project plan', from: 'Bob Example <bob@example.test>', date: 'Mon, 04 Mar 2024 10:30:00 +0000' },
  });
  const third = textMessage('Agreed.', { messageId: '<a3@example.test>', inReplyTo: '<a2@example.test>', references: '<a1@example.test> <a2@example.test>', subject: 'Re: Re: Project plan', date: 'Mon, 04 Mar 2024 11:00:00 +0000' });
  const html = htmlMessage('<h1>Receipt</h1><p>Total <a href="https://example.test/r/1">view online</a></p><script>alert(1)</script>', { messageId: '<b1@example.test>', subject: 'Your receipt', from: 'Shop <shop@example.test>', date: 'Tue, 05 Mar 2024 08:00:00 +0000' });
  const noId = textMessage('No id here.', { subject: 'Anonymous note', date: 'Wed, 06 Mar 2024 08:00:00 +0000' });
  const list = [root, reply, third, html, noId, root];
  if (edited) list.push(textMessage('One more reply.', { messageId: '<a4@example.test>', inReplyTo: '<a3@example.test>', references: '<a1@example.test> <a2@example.test> <a3@example.test>', subject: 'Re: Project plan', date: 'Tue, 07 Mar 2024 09:00:00 +0000' }));
  return list;
}

// ---- WhatsApp -------------------------------------------------------------------------------------------------------------------------------------------

/** An Android export (day first, 24 hour, `date, time - `) of an invented chat: system lines, multi-line and media messages, links. */
export function whatsappAndroidChat(edited = false): string {
  const lines = [
    '12/03/2024, 14:05 - Messages and calls are end-to-end encrypted. No one outside of this chat, not even WhatsApp, can read or listen to them. Learn more.',
    '12/03/2024, 14:05 - Alice created group "Trip"',
    '13/03/2024, 09:10 - Alice: Morning! Look at https://example.test/trip?utm_source=x&id=2.',
    '13/03/2024, 09:11 - Bob: first line',
    'second line',
    '- third line that starts with a dash',
    '13/03/2024, 09:12 - Bob: IMG-20240313-WA0001.jpg (file attached)',
    '13/03/2024, 09:13 - Alice: <Media omitted>',
    '14/03/2024, 18:00 - Alice: See https://example.test/trip?id=2&utm_source=x again and (https://example.test/b).',
    '14/03/2024, 18:01 - Bob: IMG-20240314-WA0009.jpg (file attached)',
  ];
  if (edited) lines.push('15/03/2024, 07:30 - Alice: Appended later');
  return `${lines.join('\n')}\n`;
}

export const whatsappAndroidZip = (edited = false): Uint8Array =>
  zipOfBytes({ 'WhatsApp Chat with Trip.txt': utf8(whatsappAndroidChat(edited)), 'IMG-20240313-WA0001.jpg': PNG_1X1 });

/** An iOS export (month first, `[date, time]`, 12 hour clock with seconds, a left-to-right mark before system and media lines). */
export function whatsappIosChat(): string {
  const lrm = '\u200e';
  return [
    `[3/12/24, 2:05:33 PM] Alice: ${lrm}Messages and calls are end-to-end encrypted. No one outside of this chat, not even WhatsApp, can read or listen to them.`,
    '[3/12/24, 2:06:10 PM] Alice: Hi there',
    `[3/13/24, 9:10:00 AM] Bob: ${lrm}<attachment: 00000012-PHOTO-2024-03-13-09-10-00.jpg>`,
    '[3/13/24, 9:11:00 AM] Bob: ok',
  ].join('\n');
}

export const zipOfBytes = (files: Record<string, Uint8Array>): Uint8Array => zipSync(files, { level: 6 });

// ---- the fixture list -----------------------------------------------------------------------------------------------------------------------------------

export const IMPORTER_FIXTURES: readonly ImporterFixture[] = [
  {
    kind: 'evernote-enex',
    fileName: 'Personal.enex',
    build: () => utf8(enexFile(enexFixtureNotes())),
    buildChanged: () => utf8(enexFile(enexFixtureNotes(true))),
    expected: { items: 3, notes: 3, bookmarks: 0, files: 0, attachments: 2, warnings: ['attachment-missing', 'encrypted-content'], collections: ['Personal'] },
  },
  {
    kind: 'browser-bookmarks',
    fileName: 'bookmarks.html',
    build: () => utf8(bookmarksHtml()),
    buildChanged: () => utf8(bookmarksHtml(true)),
    expected: { items: 3, notes: 0, bookmarks: 3, files: 0, attachments: 0, warnings: ['duplicate-url', 'entry-skipped'], collections: ['Bookmarks bar', 'Dev & Tools', 'Other bookmarks'] },
  },
  {
    kind: 'folder-markdown',
    fileName: 'My Folder.zip',
    build: () => zipOfBytes(folderFiles()),
    buildChanged: () => zipOfBytes(folderFiles(true)),
    expected: { items: 4, notes: 3, bookmarks: 0, files: 1, attachments: 3, warnings: [], collections: ['docs', 'notes'] },
  },
  {
    kind: 'mbox-eml',
    fileName: 'mail.mbox',
    build: () => mboxOf(mailFixtureMessages()),
    buildChanged: () => mboxOf(mailFixtureMessages(true)),
    expected: { items: 3, notes: 3, bookmarks: 0, files: 0, attachments: 6, warnings: ['duplicate-source-id'], collections: [] },
  },
  {
    kind: 'whatsapp',
    fileName: 'WhatsApp Chat with Trip.zip',
    build: () => whatsappAndroidZip(),
    buildChanged: () => whatsappAndroidZip(true),
    expected: { items: 3, notes: 1, bookmarks: 2, files: 0, attachments: 1, warnings: ['attachment-missing'], collections: [] },
  },
  {
    kind: 'instagram',
    fileName: 'instagram-user-2024-03-01.zip',
    build: () => instagramZip(),
    buildChanged: () => instagramZip(true),
    expected: { items: 5, notes: 1, bookmarks: 4, files: 0, attachments: 1, warnings: ['attachment-missing', 'group-thread-skipped'], collections: ['Recipes'] },
  },
  {
    kind: 'tiktok',
    fileName: 'user_data_tiktok.json',
    build: () => tiktokJson(),
    buildChanged: () => tiktokJson(true),
    expected: { items: 3, notes: 0, bookmarks: 3, files: 0, attachments: 0, warnings: ['list-skipped', 'short-link-pending'], collections: [] },
  },
  {
    // The source id is the SHA-256 of the file, so `buildChanged` (one PDF edited) re-imports that PDF as a NEW item and skips the other two; there is no "new version" of a PDF.
    kind: 'samsung-notes-pdf',
    fileName: 'Samsung Notes.zip',
    build: () => samsungNotesZip(),
    buildChanged: () => samsungNotesZip(true),
    expected: { items: 3, notes: 0, bookmarks: 0, files: 3, attachments: 3, warnings: ['entry-skipped', 'pages-without-text'], collections: ['Ideas'] },
  },
  {
    // Milestone 918: OneNote is read through Graph (`uploadable: false`); `build()` is the snapshot ZIP the fetch would hand over.
    kind: 'onenote',
    fileName: 'onenote-snapshot.zip',
    build: () => onenoteSnapshotZip(),
    buildChanged: () => onenoteSnapshotZip(true),
    expected: { items: 3, notes: 3, bookmarks: 0, files: 0, attachments: 2, warnings: [], collections: ['Alpha', 'Inbox', 'Projects', 'Work Notes'] },
    graph: { account: 'work', populate: populateOneNote, edit: editOneNote },
  },
  {
    // A PERSONAL account's Teams data export (the work account's self-chat arrives through Graph and is specced with the engine).
    kind: 'teams',
    fileName: 'messages.json',
    build: () => teamsExportJson(),
    buildChanged: () => teamsExportJson(true),
    expected: { items: 4, notes: 2, bookmarks: 2, files: 0, attachments: 0, warnings: ['entry-skipped'], collections: [] },
  },
];

// ---- the world ------------------------------------------------------------------------------------------------------------------------------------------

const P: ImportRunPrincipal = { kind: 'owner', id: 'owner-1' };

export interface ImporterWorld {
  fx: ReturnType<typeof openCaptureFixture>;
  service: ImportRunService;
  /** Uploads `bytes`, stages a run of `kind` and parses it; returns the run id (previewed, or failed). */
  previewed(kind: string, bytes: Uint8Array, fileName?: string): Promise<string>;
  commit(runId: string): Promise<void>;
  run(runId: string): NonNullable<ReturnType<ImportRunService['get']>>;
  /** Every job the run service and the short-link resolver queued, in order. */
  queued: EnqueueInput[];
  titles(): string[];
  textOf(itemId: string): string;
  itemByTitle(title: string): { id: string; type: string; title: string };
  close(): void;
}

/** A real hub library with the PRODUCTION registry (or `registry`) and the parse run in process. */
export function importerWorld(registry: ImporterRegistry = createImporterRegistry(PRODUCTION_IMPORTERS), options: { limits?: Parameters<typeof createImportRunService>[1]['limits']; shortLinks?: Partial<ShortLinkDeps>; workers?: WorkerRunner; batchMax?: number; hooks?: Parameters<typeof createImportRunService>[1]['hooks'] } = {}): ImporterWorld {
  const fx = openCaptureFixture();
  const queued: EnqueueInput[] = [];
  const enqueue = (input: EnqueueInput): { id: string; created: boolean } => { queued.push(input); return { id: `job-${queued.length}`, created: true }; };
  const service = createImportRunService(fx.ctx, {
    items: fx.items, collections: fx.collections, tags: fx.tags, attachments: fx.attachments, docs: fx.docs, blobs: fx.blobs, registry,
    workers: options.workers ?? inProcessImportWorkers(registry), workDir: `${fx.paths.workersDir}/import`,
    enqueue, ...(options.batchMax === undefined ? {} : { batchMax: options.batchMax }), ...(options.hooks === undefined ? {} : { hooks: options.hooks }),
    // Milestone 916: the TikTok short-link resolution over the fixture's own capture service (the spec supplies the fetcher, the clock and the throttle).
    shortLinks: { capture: fx.capture, enqueue, ...options.shortLinks },
    ...(options.limits === undefined ? {} : { limits: options.limits }),
  });
  const world: ImporterWorld = {
    fx, service, queued,
    async previewed(kind, bytes, fileName = 'upload.bin') {
      const uploadId = await fx.upload(bytes, { name: fileName });
      const id = service.stage({ uploadId, sourceKind: kind, fileName }, P).id;
      await service.runParse({ runId: id }, 1);
      return id;
    },
    async commit(runId) {
      const digest = service.preview(runId).digest;
      service.startCommit(runId, digest, P);
      await service.runCommit({ runId }, 1);
    },
    run: (runId) => service.get(runId)!,
    titles: () => (fx.rows('SELECT title FROM items ORDER BY title') as Array<{ title: string }>).map((r) => r.title),
    textOf: (itemId) => noteStateToMarkdown(fx.docs.getState(itemId).state),
    itemByTitle: (title) => fx.rows('SELECT id, type, title FROM items WHERE title = ?', title)[0] as { id: string; type: string; title: string },
    close: () => fx.close(),
  };
  return world;
}
