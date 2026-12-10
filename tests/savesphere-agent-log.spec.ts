// The Agent's opaque update log driven by real Yjs. Lives here, not under apps/device-agent, because the Agent must never
// declare or import Yjs (PD-169; `check-package-boundaries.mjs` scans every file under apps/device-agent, specs included).
// Run by `npm run test:electron` (vitest.electron.config.mts includes tests/savesphere-*.spec.ts).
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { DOC_STATE_CEILING_BYTES, DOC_UPDATE_CEILING_BYTES, captureUpdates, collectBlocks, blockIdOf, contentFragment, createNoteDoc } from '@dude-devtools/savesphere-doc';
import { DOC_PUSH_BATCH_BYTES, DOC_STATE_CEILING_BYTES as AGENT_STATE, DOC_UPDATE_CEILING_BYTES as AGENT_UPDATE } from '../apps/device-agent/src/savesphere/ceilings.js';
import { ackPending, append, compact, emptyLog, lastSeq, materialize, pendingBatch, pull, queuePending } from '../apps/device-agent/src/savesphere/update-log.js';
import type { UpdateLog } from '../apps/device-agent/src/savesphere/update-log.js';
import { buildNote, paragraph, sequentialIds } from '../packages/savesphere-doc/src/__fixtures__/note-builder.js';
import { FakeHub as ReplicaFakeHub, hubItem, makeReplica } from '../apps/device-agent/src/savesphere/replica-fixtures.js';
import { createReplicaSyncDriver } from '../apps/device-agent/src/savesphere/replica-sync.js';
import type { ReplicaSyncDriver } from '../apps/device-agent/src/savesphere/replica-sync.js';
import type { SaveSphereReplica } from '../apps/device-agent/src/savesphere/replica.js';

const agentDir = path.resolve(import.meta.dirname, '../apps/device-agent/src/savesphere');

describe('Agent boundary', () => {
  it('repeats the doc package ceilings exactly and keeps a push batch at twice the frame', () => {
    expect(AGENT_STATE).toBe(DOC_STATE_CEILING_BYTES);
    expect(AGENT_UPDATE).toBe(DOC_UPDATE_CEILING_BYTES);
    expect(DOC_PUSH_BATCH_BYTES).toBe(2 * DOC_UPDATE_CEILING_BYTES);
  });

  it('has no Yjs, lib0 or doc-package import anywhere under apps/device-agent', () => {
    const sources: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.ts')) sources.push(full);
      }
    };
    walk(path.resolve(agentDir, '../..'));
    expect(sources.length).toBeGreaterThan(50);
    const forbidden = /(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)['"](?:yjs|lib0|y-protocols|@dude-devtools\/savesphere-doc|@dude-devtools\/savesphere-editor|@dude-devtools\/collab-doc)(?:\/[^'"]*)?['"]/;
    expect(sources.filter((file) => forbidden.test(readFileSync(file, 'utf8')))).toEqual([]);
    const manifest = JSON.parse(readFileSync(path.resolve(agentDir, '../../package.json'), 'utf8')) as { dependencies: Record<string, string> };
    expect(Object.keys(manifest.dependencies).filter((d) => /yjs|lib0|savesphere-(?:doc|editor)|collab-doc/.test(d))).toEqual([]);
  });
});

/** The Hub's part of the protocol: numbers every update per document, keeps the log, and hands out snapshots. */
class FakeHub {
  readonly master = createNoteDoc();
  baseSeq = 0;
  entries: Array<{ seq: number; bytes: Uint8Array }> = [];
  private seq = 0;

  accept(batch: ReadonlyArray<Uint8Array>): void {
    for (const bytes of batch) {
      Y.applyUpdate(this.master, bytes);
      this.entries.push({ seq: ++this.seq, bytes });
    }
  }

  snapshot(): { bytes: Uint8Array; seq: number } {
    return { bytes: Y.encodeStateAsUpdate(this.master), seq: this.seq };
  }

  /** Drops numbered updates up to the current sequence, as the compaction schedule will. */
  compactAll(): void {
    this.baseSeq = this.seq;
    this.entries = [];
  }

  pullAfter(afterSeq: number): { snapshot: { bytes: Uint8Array; seq: number } | null; entries: Array<{ seq: number; bytes: Uint8Array }> } {
    return { snapshot: afterSeq < this.baseSeq ? this.snapshot() : null, entries: this.entries.filter((e) => e.seq > afterSeq) };
  }
}

/** One desktop: the Agent's opaque log plus the renderer's Y.Doc that applies it. */
class Replica {
  readonly renderer = createNoteDoc();
  log: UpdateLog;
  private ops = 0;

  constructor(docId: string, private readonly name: string) {
    this.log = emptyLog(docId);
  }

  private commit(result: { ok: boolean; log: UpdateLog }): void {
    expect(result.ok).toBe(true);
    this.log = result.log;
  }

  edit(change: (fragment: Y.XmlFragment) => void): void {
    const updates = captureUpdates(this.renderer, () => change(contentFragment(this.renderer)));
    for (const update of updates) this.commit(queuePending(this.log, `${this.name}-${++this.ops}`, update));
  }

  /** Push the outbox, then pull and apply everything newer; rebases the log onto the Hub's snapshot when asked or required. */
  sync(hub: FakeHub, options: { rebase?: boolean } = {}): void {
    for (let batch = pendingBatch(this.log); batch.length > 0; batch = pendingBatch(this.log)) {
      hub.accept(batch.map((p) => p.bytes));
      this.commit(ackPending(this.log, batch.map((p) => p.opId)));
    }
    const pulled = hub.pullAfter(lastSeq(this.log));
    if (pulled.snapshot) {
      this.commit(compact(this.log, pulled.snapshot.bytes, pulled.snapshot.seq));
      Y.applyUpdate(this.renderer, pulled.snapshot.bytes);
    } else {
      for (const entry of pulled.entries) {
        this.commit(append(this.log, entry.seq, entry.bytes));
        Y.applyUpdate(this.renderer, entry.bytes);
      }
    }
    if (options.rebase) {
      const snapshot = hub.snapshot();
      this.commit(compact(this.log, snapshot.bytes, snapshot.seq));
    }
  }

  /** What a restarted renderer sees: a fresh document built only from the Agent's bytes, in order. */
  reopen(): Y.Doc {
    const doc = createNoteDoc();
    for (const bytes of materialize(this.log)) Y.applyUpdate(doc, bytes);
    return doc;
  }
}

const shape = (doc: Y.Doc): { xml: string; ids: string[] } => ({
  xml: contentFragment(doc).toString(),
  ids: collectBlocks(contentFragment(doc)).map((b) => blockIdOf(b.element) ?? ''),
});

describe('two replicas through the opaque log protocol (real Yjs)', () => {
  it('converge after one goes offline, edits, reconnects, pulls and rebases', () => {
    const hub = new FakeHub();
    const a = new Replica('doc-1', 'A');
    const b = new Replica('doc-1', 'B');
    const ids = sequentialIds('seed');

    a.edit((f) => f.push([paragraph('first paragraph', ids()), paragraph('second paragraph', ids()), paragraph('third paragraph', ids())]));
    a.sync(hub);
    b.sync(hub);
    expect(shape(b.renderer)).toEqual(shape(a.renderer));
    hub.compactAll();

    // B is offline: five local edits, including one inside a paragraph A also edits.
    b.edit((f) => ((f.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, 'B-OFFLINE '));
    b.edit((f) => f.insert(1, [paragraph('inserted by B', 'b-new-1')]));
    b.edit((f) => f.delete(3, 1));
    b.edit((f) => f.push([paragraph('appended by B', 'b-new-2')]));
    b.edit((f) => (f.get(2) as Y.XmlElement).setAttribute('blockId', 'b-renamed'));
    expect(b.log.pending).toHaveLength(5);

    // A keeps working and syncs several times while B is away.
    a.edit((f) => ((f.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(15, ' A-ONLINE'));
    a.sync(hub);
    a.edit((f) => f.push([paragraph('appended by A', 'a-new-1')]));
    a.sync(hub);
    hub.compactAll();

    // B restarts while offline and still shows its pending edits from the Agent's bytes alone.
    expect(shape(b.reopen())).toEqual(shape(b.renderer));

    // Reconnect: B's last numbered update is older than the Hub's base, so the Hub answers with a snapshot and B rebases.
    b.sync(hub);
    a.sync(hub);
    expect(b.log.baseSeq).toBeGreaterThan(0);
    expect(b.log.snapshot).not.toBeNull();
    expect(b.log.pending).toHaveLength(0);

    const reference = shape(hub.master);
    expect(shape(a.renderer)).toEqual(reference);
    expect(shape(b.renderer)).toEqual(reference);
    expect(shape(a.reopen())).toEqual(reference);
    expect(shape(b.reopen())).toEqual(reference);
    expect(Y.encodeStateVector(a.reopen())).toEqual(Y.encodeStateVector(hub.master));
    expect(reference.xml).toContain('B-OFFLINE');
    expect(reference.xml).toContain('A-ONLINE');
    expect(reference.ids).toEqual(expect.arrayContaining(['b-new-1', 'b-new-2', 'a-new-1']));

    // A further rebase shrinks the log to the snapshot alone and changes nothing for the renderer.
    a.sync(hub, { rebase: true });
    b.sync(hub, { rebase: true });
    expect(a.log.entries).toHaveLength(0);
    expect(b.log.entries).toHaveLength(0);
    expect(shape(a.reopen())).toEqual(reference);
    expect(shape(b.reopen())).toEqual(reference);
  });

  it('keeps pending local edits across a rebase and still converges', () => {
    const hub = new FakeHub();
    const a = new Replica('doc-2', 'A');
    const b = new Replica('doc-2', 'B');
    a.edit((f) => f.push([paragraph('shared', 'p1')]));
    a.sync(hub);
    b.sync(hub);
    b.edit((f) => ((f.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(6, ' B1'));
    a.edit((f) => ((f.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, 'A1 '));
    a.sync(hub);
    // B rebases onto the Hub's snapshot before it has pushed.
    const snapshot = hub.snapshot();
    b.log = compact(b.log, snapshot.bytes, snapshot.seq).log;
    expect(b.log.pending).toHaveLength(1);
    expect(shape(b.reopen()).xml).toContain('A1');
    expect(shape(b.reopen()).xml).toContain('B1');
    b.sync(hub);
    a.sync(hub);
    expect(shape(a.renderer)).toEqual(shape(hub.master));
    expect(shape(b.reopen())).toEqual(shape(hub.master));
  });

  it('applies the same update twice harmlessly, as happens when a pushed op returns through the pull', () => {
    const hub = new FakeHub();
    const a = new Replica('doc-3', 'A');
    a.edit((f) => f.push([paragraph('once', 'p1')]));
    a.sync(hub);
    const before = shape(a.reopen());
    for (const e of hub.entries) Y.applyUpdate(a.renderer, e.bytes);
    expect(shape(a.renderer)).toEqual(before);
  });
});

/** The Hub of the real-replica harness: the fixture Hub numbers updates and serves rows, and its merged document is a real Y.Doc that supplies snapshots. */
class YjsHub extends ReplicaFakeHub {
  readonly master = createNoteDoc();
  constructor() {
    super();
    this.snapshotOf = () => Y.encodeStateAsUpdate(this.master);
  }

  override async pushDocUpdates(itemId: string, updates: readonly string[]): ReturnType<ReplicaFakeHub['pushDocUpdates']> {
    for (const update of updates) Y.applyUpdate(this.master, new Uint8Array(Buffer.from(update, 'base64')));
    return super.pushDocUpdates(itemId, updates);
  }
}

/** One desktop with the REAL replica (`savesphere-replica.db` in memory) and sync driver; the renderer's Y.Doc applies what the Agent hands back. */
class Desktop {
  readonly renderer = createNoteDoc();
  readonly replica: SaveSphereReplica;
  readonly driver: ReplicaSyncDriver;
  private readonly close: () => void;

  constructor(readonly itemId: string, hub: YjsHub, name: string) {
    const made = makeReplica({ idPrefix: name });
    this.replica = made.replica;
    this.close = made.close;
    this.replica.markEnabled();
    this.replica.markConfirmed();
    this.driver = createReplicaSyncDriver({ replica: this.replica, hub });
  }

  edit(change: (fragment: Y.XmlFragment) => void): void {
    for (const update of captureUpdates(this.renderer, () => change(contentFragment(this.renderer)))) this.replica.appendLocalUpdate(this.itemId, update);
  }

  async sync(): Promise<void> {
    const status = await this.driver.syncOnce();
    expect(status.error).toBeNull();
    const doc = this.replica.materializeDoc(this.itemId);
    for (const bytes of [...(doc?.snapshot ? [doc.snapshot] : []), ...(doc?.updates.map((u) => u.bytes) ?? [])]) Y.applyUpdate(this.renderer, bytes);
  }

  /** What a restarted renderer sees: a fresh document built only from the Agent's bytes. */
  reopen(): Y.Doc {
    const fresh = createNoteDoc();
    const doc = this.replica.materializeDoc(this.itemId);
    for (const bytes of [...(doc?.snapshot ? [doc.snapshot] : []), ...(doc?.updates.map((u) => u.bytes) ?? []), ...(doc?.pending.map((p) => p.bytes) ?? [])]) Y.applyUpdate(fresh, bytes);
    return fresh;
  }

  dispose(): void { this.close(); }
}

describe('two desktops through the real replica database and syncOnce (real Yjs)', () => {
  it('converge after one goes offline, restarts, reconnects past a compaction and rebases, with its pending edits pushed', async () => {
    const hub = new YjsHub();
    hub.addItem(hubItem('doc-1'));
    const a = new Desktop('doc-1', hub, 'A');
    const b = new Desktop('doc-1', hub, 'B');
    const ids = sequentialIds('seed');
    try {
      await a.sync();
      a.edit((f) => f.push([paragraph('first paragraph', ids()), paragraph('second paragraph', ids()), paragraph('third paragraph', ids())]));
      await a.sync();
      await b.sync();
      expect(shape(b.renderer)).toEqual(shape(a.renderer));
      hub.compactDoc('doc-1');

      // B is offline with five local edits (one inside a paragraph A also edits), stored by the Agent as opaque pending rows.
      b.edit((f) => ((f.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, 'B-OFFLINE '));
      b.edit((f) => f.insert(1, [paragraph('inserted by B', 'b-new-1')]));
      b.edit((f) => f.delete(3, 1));
      b.edit((f) => f.push([paragraph('appended by B', 'b-new-2')]));
      b.edit((f) => (f.get(2) as Y.XmlElement).setAttribute('blockId', 'b-renamed'));
      expect(b.replica.outbox().docUpdates.pending).toBe(5);

      a.edit((f) => ((f.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(15, ' A-ONLINE'));
      await a.sync();
      a.edit((f) => f.push([paragraph('appended by A', 'a-new-1')]));
      await a.sync();
      hub.compactDoc('doc-1');

      // B restarts: the renderer rebuilds its pending edits from the Agent's bytes alone.
      expect(shape(b.reopen())).toEqual(shape(b.renderer));

      // Reconnect: the Hub's log no longer covers B, so the driver pushes the pending edits, finds the document moved with no rows to pull and rebases onto the snapshot.
      await b.sync();
      await a.sync();
      expect(b.replica.outbox().docUpdates.pending).toBe(0);
      const doc = b.replica.materializeDoc('doc-1');
      expect(doc?.snapshot).not.toBeNull();
      expect(doc?.baseSeq).toBeGreaterThan(0);

      const reference = shape(hub.master);
      expect(shape(a.reopen())).toEqual(reference);
      expect(shape(b.reopen())).toEqual(reference);
      expect(Y.encodeStateVector(a.reopen())).toEqual(Y.encodeStateVector(hub.master));
      expect(Y.encodeStateVector(b.reopen())).toEqual(Y.encodeStateVector(hub.master));
      expect(reference.xml).toContain('B-OFFLINE');
      expect(reference.xml).toContain('A-ONLINE');
      expect(reference.ids).toEqual(expect.arrayContaining(['b-new-1', 'b-new-2', 'a-new-1']));
    } finally {
      a.dispose();
      b.dispose();
    }
  });

  it("keeps pending local edits across a rebase onto the Hub snapshot and still converges", async () => {
    const hub = new YjsHub();
    hub.addItem(hubItem('doc-2'));
    const a = new Desktop('doc-2', hub, 'A');
    const b = new Desktop('doc-2', hub, 'B');
    try {
      await a.sync();
      a.edit((f) => f.push([paragraph('shared', 'p1')]));
      await a.sync();
      await b.sync();
      b.edit((f) => ((f.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(6, ' B1'));
      a.edit((f) => ((f.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, 'A1 '));
      await a.sync();
      // B rebases onto the Hub's snapshot before it has pushed: the Agent keeps its pending update after the snapshot.
      const snapshot = Y.encodeStateAsUpdate(hub.master);
      b.replica.applyDocSnapshot('doc-2', snapshot, hub.docs.get('doc-2')?.lastSeq ?? 0);
      expect(b.replica.materializeDoc('doc-2')?.pending).toHaveLength(1);
      expect(shape(b.reopen()).xml).toContain('A1');
      expect(shape(b.reopen()).xml).toContain('B1');
      await b.sync();
      await a.sync();
      expect(shape(a.renderer)).toEqual(shape(hub.master));
      expect(shape(b.reopen())).toEqual(shape(hub.master));
    } finally {
      a.dispose();
      b.dispose();
    }
  });
});

describe('ceilings against real documents', () => {
  it('refuses a 50,000-word note as one update but takes it as a snapshot, because snapshots are bounded by the state ceiling only', () => {
    const { doc } = buildNote({ words: 50_000, seed: 3 });
    const state = Y.encodeStateAsUpdate(doc);
    console.log(`[863] 50,000-word state ${(state.byteLength / 1024).toFixed(1)} KiB (update ceiling ${DOC_UPDATE_CEILING_BYTES / 1024} KiB, state ceiling ${DOC_STATE_CEILING_BYTES / 1024 / 1024} MiB)`);
    expect(state.byteLength).toBeGreaterThan(DOC_UPDATE_CEILING_BYTES);
    expect(append(emptyLog('big'), 1, state)).toMatchObject({ ok: false, reason: 'update-too-large' });
    const rebased = compact(emptyLog('big'), state, 7);
    expect(rebased.ok).toBe(true);
    const reopened = createNoteDoc();
    for (const bytes of materialize(rebased.log)) Y.applyUpdate(reopened, bytes);
    expect(shape(reopened)).toEqual(shape(doc));
    expect(pull(rebased.log, 0).snapshot?.seq).toBe(7);
  });

  it('accepts a real update at the ceiling and refuses one byte over', () => {
    const doc = createNoteDoc();
    const text = 'x'.repeat(DOC_UPDATE_CEILING_BYTES - 200);
    const updates = captureUpdates(doc, () => contentFragment(doc).push([paragraph(text, 'big-1')]));
    expect(updates).toHaveLength(1);
    expect(updates[0].byteLength).toBeLessThanOrEqual(DOC_UPDATE_CEILING_BYTES);
    expect(append(emptyLog('d'), 1, updates[0])).toMatchObject({ ok: true });
    const padded = new Uint8Array(DOC_UPDATE_CEILING_BYTES + 1);
    padded.set(updates[0]);
    expect(append(emptyLog('d'), 1, padded)).toMatchObject({ ok: false, reason: 'update-too-large' });
  });
});
