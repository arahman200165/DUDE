import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMirrorEngine } from './mirror-engine';
import { createMirrorIncoming } from './mirror-incoming';
import { createMirrorIncomingService } from './mirror-incoming-service';
import type { MirrorIncomingService } from './mirror-incoming-service';
import { createNodeMirrorFs } from './mirror-fs';
import { createMemAttachments, createMemJournal, ITEM1, payload, testGrant } from './mirror-test-kit';
import { watchMirrorFolder } from './mirror-watcher';
import type { MirrorWatchHandle } from './mirror-watcher';

/** The real watcher, the real file system and the real settle check over a temporary folder (a fake journal: the Agent is not part of this). */
const sha = (v: string | Uint8Array): string => createHash('sha256').update(v).digest('hex');
let dir: string;
let handle: MirrorWatchHandle | null = null;
let svc: MirrorIncomingService | null = null;
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'dude-mirror-watch-'))); });
afterEach(() => { handle?.close(); handle = null; svc?.stopAll(); svc = null; rmSync(dir, { recursive: true, force: true }); });

async function until<T>(read: () => Promise<T | null | false> | T | null | false, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value !== null && value !== false && value !== undefined) return value;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 40));
  }
}

function setup() {
  const fs = createNodeMirrorFs();
  const journal = createMemJournal();
  const grant = testGrant({ root: dir });
  const engine = createMirrorEngine({ fs, journal: journal.port, trash: { moveToRecycleBin: async () => undefined }, attachments: createMemAttachments().source, sha256Hex: (b) => sha(b), now: () => Date.now(), deviceLabel: 'PC' });
  const taken: Array<{ kind: string; path: string; itemId: string | null }> = [];
  let s!: MirrorIncomingService;
  const incoming = createMirrorIncoming({ fs, journal: journal.port, engine, sha256Hex: (b) => sha(b), now: () => Date.now(), emit: (g, d) => s.emit(g, d), hasPending: (g, i) => s.hasPending(g, i), noteTooLarge: (g, p) => s.noteTooLarge(g, p), scanMinAgeMs: 250 });
  s = createMirrorIncomingService({ incoming, fs, exclusive: (_g, w) => w(), onReady: () => undefined, onChange: () => undefined, settleMs: 150, graceMs: 300 });
  svc = s;
  s.attach(grant);
  handle = watchMirrorFolder(dir, (rel) => s.notifyChange(grant.id, rel), () => s.rescan(grant.id), () => undefined);
  const drain = async (): Promise<void> => { const { events } = await s.take(50); for (const e of events) { taken.push({ kind: e.kind, path: e.path, itemId: e.itemId }); await s.resolve({ eventId: e.eventId, outcome: 'ignored' }); } };
  return { fs, journal, grant, engine, s, taken, drain };
}

describe('the real watcher over a real folder', () => {
  it('reports a created file once it has settled, never half way', async () => {
    const k = setup();
    expect(handle).not.toBeNull();
    mkdirSync(join(dir, 'Work'));
    writeFileSync(join(dir, 'Work', 'Idea.md'), 'first part');
    await new Promise((r) => setTimeout(r, 60));
    writeFileSync(join(dir, 'Work', 'Idea.md'), 'first part and the rest\n');
    const e = await until(async () => { const { events } = await k.s.take(5); return events[0] ?? null; });
    expect(e).toMatchObject({ kind: 'new', path: 'Work/Idea.md', fileText: 'first part and the rest\n' });
  });

  it('reports a modified file with the journal base, ignores its own write and the temp folder', async () => {
    const k = setup();
    await k.engine.push(k.grant, payload());
    const path = k.journal.row(k.grant.id, ITEM1)!.path;
    await new Promise((r) => setTimeout(r, 900)); // the engine's own write and temp file settle: nothing is reported
    expect((await k.s.take(5)).events).toEqual([]);
    const text = readFileSync(join(dir, ...path.split('/')), 'utf8');
    writeFileSync(join(dir, ...path.split('/')), `${text}\nTheir line\n`);
    const e = await until(async () => { const { events } = await k.s.take(5); return events[0] ?? null; });
    expect(e).toMatchObject({ kind: 'changed', itemId: ITEM1, path, baseBody: 'Hello world\n' });
    expect(e.fileText).toContain('Their line');
  });

  it('reports a deleted file after the grace period and leaves the file system alone', async () => {
    const k = setup();
    await k.engine.push(k.grant, payload());
    const path = k.journal.row(k.grant.id, ITEM1)!.path;
    await new Promise((r) => setTimeout(r, 900));
    unlinkSync(join(dir, ...path.split('/')));
    const e = await until(async () => { const { events } = await k.s.take(5); return events[0] ?? null; }, 10000);
    expect(e).toMatchObject({ kind: 'gone', itemId: ITEM1, path });
    await k.drain();
  });

  it('a catch-up scan at attach finds what changed while the app was closed', async () => {
    writeFileSync(join(dir, 'While closed.md'), 'made offline\n');
    await new Promise((r) => setTimeout(r, 400));
    const k = setup();
    const e = await until(async () => { const { events } = await k.s.take(5); return events[0] ?? null; });
    expect(e).toMatchObject({ kind: 'new', path: 'While closed.md' });
  });
});
