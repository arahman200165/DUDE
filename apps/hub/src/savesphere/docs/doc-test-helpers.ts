import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as Y from 'yjs';
import type { Db } from '@dude-devtools/sqlite-store';
import { BLOCK_ID_ATTR, WIKILINK_NODE_NAME, captureUpdates, contentFragment, createNoteDoc } from '@dude-devtools/savesphere-doc';
import { hubPaths } from '../../config/data-dir.js';
import { openSaveSphereDb } from '../../savesphere-db/open.js';
import type { SaveSphereDb } from '../../savesphere-db/open.js';
import { createDocStore } from './doc-store.js';
import type { DocAuditEvent, DocStore, DocStoreOptions } from './doc-store.js';
import type { DerivedLinkInput, DocHost, Scheduler, UnresolvedDerivedLinkInput } from './materializer.js';

/** Fixtures shared by the doc store, materializer and socket specs: a real `savesphere.db`, real Yjs and a manual clock. */
export const T0 = Date.parse('2026-10-31T12:00:00.000Z');

export interface Clock {
  t: number;
}

export interface ManualScheduler extends Scheduler {
  advance(ms: number): void;
  pending(): number;
}

export function manualScheduler(clock: Clock): ManualScheduler {
  const tasks: Array<{ at: number; fn: () => void }> = [];
  return {
    after(ms, fn) {
      const task = { at: clock.t + ms, fn };
      tasks.push(task);
      return () => { const i = tasks.indexOf(task); if (i >= 0) tasks.splice(i, 1); };
    },
    advance(ms) {
      clock.t += ms;
      for (;;) {
        const due = tasks.filter((task) => task.at <= clock.t).sort((a, b) => a.at - b.at)[0];
        if (due === undefined) return;
        tasks.splice(tasks.indexOf(due), 1);
        due.fn();
      }
    },
    pending: () => tasks.length,
  };
}

export interface FakeHost extends DocHost {
  links: Array<{ itemId: string; links: Array<DerivedLinkInput | UnresolvedDerivedLinkInput> }>;
  feed: Array<{ itemId: string; seq: number; deviceId: string | null; docId?: string }>;
}

export function fakeHost(): FakeHost {
  const host: FakeHost = {
    links: [],
    feed: [],
    replaceDerivedLinks: (itemId, links) => { host.links.push({ itemId, links: [...links] }); },
    appendDocFeed: (entry) => { host.feed.push({ itemId: entry.itemId, seq: entry.seq, deviceId: entry.deviceId, ...(entry.docId === undefined ? {} : { docId: entry.docId }) }); },
  };
  return host;
}

export interface DocFixture {
  sdb: SaveSphereDb;
  db: Db;
  clock: Clock;
  scheduler: ManualScheduler;
  host: FakeHost;
  audits: DocAuditEvent[];
  store: DocStore;
  note(id: string, type?: string): string;
  close(): void;
}

export function docFixture(options: Partial<Pick<DocStoreOptions, 'limits' | 'cacheSize'>> & { dir?: string } = {}): DocFixture {
  const opened = openSaveSphereDb(hubPaths(options.dir ?? mkdtempSync(path.join(os.tmpdir(), 'ss-docs-'))));
  if (opened.status !== 'ready') throw new Error('savesphere.db not ready');
  const { db } = opened.store;
  const clock: Clock = { t: T0 };
  const scheduler = manualScheduler(clock);
  const host = fakeHost();
  const audits: DocAuditEvent[] = [];
  let n = 0;
  const store = createDocStore({
    db, now: () => clock.t, host, scheduler,
    ...(options.limits ? { limits: options.limits } : {}),
    ...(options.cacheSize === undefined ? {} : { cacheSize: options.cacheSize }),
    newId: () => `snap-${(n += 1)}`,
    audit: (event) => { audits.push(event); },
  });
  return {
    sdb: opened.store, db, clock, scheduler, host, audits, store,
    note(id, type = 'note') {
      db.prepare('INSERT INTO items(id, type, title, created_at, updated_at) VALUES(?, ?, ?, ?, ?)').run(id, type, 't', new Date(T0).toISOString(), new Date(T0).toISOString());
      return id;
    },
    close() { store.dispose(); opened.store.close(); },
  };
}

/** A client replica: a Y.Doc and the updates its edits emit. */
export interface Replica {
  doc: Y.Doc;
  edit(run: (fragment: Y.XmlFragment) => void): Uint8Array[];
}

export function replica(from?: Uint8Array): Replica {
  const doc = createNoteDoc();
  if (from) Y.applyUpdate(doc, from);
  return { doc, edit: (run) => captureUpdates(doc, () => doc.transact(() => run(contentFragment(doc)))) };
}

export function addParagraph(fragment: Y.XmlFragment, blockId: string, text: string, index = fragment.length): Y.XmlElement {
  const paragraph = new Y.XmlElement('paragraph');
  fragment.insert(index, [paragraph]);
  paragraph.setAttribute(BLOCK_ID_ATTR, blockId);
  const run = new Y.XmlText();
  paragraph.insert(0, [run]);
  run.insert(0, text);
  return paragraph;
}

export function addWikilink(paragraph: Y.XmlElement, targetItemId: string, label: string): void {
  const link = new Y.XmlElement(WIKILINK_NODE_NAME);
  paragraph.insert(paragraph.length, [link]);
  link.setAttribute('targetItemId', targetItemId);
  link.setAttribute('label', label);
}

/** A wikilink as the editor's input rule makes it: text only, no `targetItemId`, optionally a target block (`[[Title#^id]]`). */
export function addTextWikilink(paragraph: Y.XmlElement, targetText: string, options: { label?: string; targetBlockId?: string } = {}): void {
  const link = new Y.XmlElement(WIKILINK_NODE_NAME);
  paragraph.insert(paragraph.length, [link]);
  link.setAttribute('targetText', targetText);
  link.setAttribute('label', options.label ?? targetText);
  if (options.targetBlockId) link.setAttribute('blockId', options.targetBlockId);
}

export const blocksOf = (db: Db, itemId: string): Array<{ ordinal: number; block_id: string; kind: string; text: string }> =>
  db.prepare('SELECT ordinal, block_id, kind, text FROM doc_blocks WHERE item_id = ? ORDER BY ordinal').all(itemId) as Array<{ ordinal: number; block_id: string; kind: string; text: string }>;

export const countRows = (db: Db, table: string, itemId?: string): number => {
  const row = itemId === undefined ? db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() : db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE item_id = ?`).get(itemId);
  return (row as { n: number }).n;
};
