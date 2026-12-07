import * as Y from 'yjs';
import { createDocServices } from '../docs/wire.js';
import type { DocStore } from '../docs/doc-store.js';
import { openAttachmentsFixture } from '../attachments-fixture.js';
import { createCaptureService } from './capture-service.js';
import type { CaptureServiceDeps } from './capture-service.js';

/**
 * Spec fixture for the capture service (Milestone 894): the attachments fixture (a real `savesphere.db`, the notes-core services, a real blob store and the real upload service), the
 * document store built the way `createHubSaveSphere` builds it (bound back into the items service, with the same `touchContent` listener), and the capture service over them. The materializer
 * never fires by itself (a scheduler that never runs); the service runs it explicitly.
 */
export function openCaptureFixture(options: { hooks?: CaptureServiceDeps['hooks']; stateLimit?: number; onBookmarkCreated?: CaptureServiceDeps['onBookmarkCreated'] } = {}) {
  const fx = openAttachmentsFixture();
  const docs: DocStore = createDocServices({
    ctx: fx.ctx, links: fx.links, scheduler: { after: () => () => {} },
    ...(options.stateLimit === undefined ? {} : { limits: { stateBytes: options.stateLimit } }),
  });
  fx.bindDocs({ ensureDoc: (itemId) => docs.ensureDoc(itemId), copyDoc: (from, to) => { docs.copyDoc(from, to); } });
  docs.onApplied((event) => {
    if (event.origin === 'hub-repair') return;
    fx.items.touchContent(event.itemId, event.deviceId === null ? { kind: 'owner' } : { kind: 'device', id: event.deviceId });
  });
  let blockCounter = 0;
  const capture = createCaptureService(fx.ctx, {
    items: fx.items, attachments: fx.attachments, docs, makeBlockId: () => `blk${(++blockCounter).toString(36).padStart(5, '0')}`,
    ...(options.hooks === undefined ? {} : { hooks: options.hooks }),
    ...(options.onBookmarkCreated === undefined ? {} : { onBookmarkCreated: options.onBookmarkCreated }),
  });
  return {
    ...fx,
    docs,
    capture,
    /** The Yjs document of an item as Markdown-free structure: the merged state decoded. */
    docOf(itemId: string): Y.Doc {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, docs.getState(itemId).state);
      return doc;
    },
    count(table: string, where = '', ...params: Array<string | number>): number {
      return Number((fx.db.prepare(`SELECT COUNT(*) AS n FROM ${table}${where === '' ? '' : ` WHERE ${where}`}`).get(...params) as { n: number }).n);
    },
    close() {
      docs.dispose();
      fx.close();
    },
  };
}

export type CaptureFixture = ReturnType<typeof openCaptureFixture>;

let keyCounter = 0;
/** A fresh valid idempotency key (a UUID-shaped string; the service only checks the character set and length). */
export const nextKey = (): string => `0192f0f4-7b7a-7a3e-8e1a-${(++keyCounter).toString(16).padStart(12, '0')}`;
