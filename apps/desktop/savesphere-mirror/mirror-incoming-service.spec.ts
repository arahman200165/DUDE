import { describe, expect, it } from 'vitest';
import { createMirrorIncoming } from './mirror-incoming';
import type { MirrorIncomingDraft } from './mirror-incoming';
import { MIRROR_QUEUE_MAX, MIRROR_TAKEN_TIMEOUT_MS, createMirrorIncomingService } from './mirror-incoming-service';
import type { MirrorIncomingService } from './mirror-incoming-service';
import { ITEM1, createEngineKit, payload, sha } from './mirror-test-kit';

const SETTLE = 1000;
const GRACE = 3000;

function make() {
  const base = createEngineKit();
  let now = Date.parse('2026-12-09T10:00:00Z') + 600_000;
  const timers: Array<{ at: number; fn: () => void; id: number }> = [];
  let nextId = 1;
  const ready = { count: 0 };
  let svc!: MirrorIncomingService;
  const incoming = createMirrorIncoming({
    fs: base.mem.fs, journal: base.journal.port, engine: base.engine, sha256Hex: (b) => sha(b), now: () => now,
    emit: (g, d) => svc.emit(g, d), hasPending: (g, i) => svc.hasPending(g, i), noteTooLarge: (g, p) => svc.noteTooLarge(g, p), yieldNow: async () => undefined,
  });
  svc = createMirrorIncomingService({
    incoming, fs: base.mem.fs, exclusive: (_id, work) => work(), onReady: () => { ready.count += 1; }, onChange: () => undefined, now: () => now,
    setTimer: (fn, ms) => { const t = { at: now + ms, fn, id: nextId++ }; timers.push(t); return t.id; },
    clearTimer: (h) => { const i = timers.findIndex((t) => t.id === h); if (i >= 0) timers.splice(i, 1); },
    settleMs: SETTLE, graceMs: GRACE, reconcileMs: 3_600_000,
  });
  const flush = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
  const advance = async (ms: number): Promise<void> => {
    const target = now + ms;
    for (;;) {
      await flush();
      const due = timers.filter((t) => t.at <= target).sort((a, b) => a.at - b.at)[0];
      if (due === undefined) break;
      timers.splice(timers.indexOf(due), 1);
      now = Math.max(now, due.at);
      due.fn();
    }
    now = target;
    await flush();
  };
  const pushNote = async (over = {}): Promise<string> => { await base.engine.push(base.grant, payload(over)); return base.journal.row(base.grant.id, (over as { itemId?: string }).itemId ?? ITEM1)!.path; };
  return { ...base, svc, advance, flush, ready, pushNote, clock: () => now, setNow: (v: number) => { now = v; } };
}

const take = async (k: ReturnType<typeof make>, limit = 50) => k.svc.take(limit);

describe('the incoming service', () => {
  it('runs a catch-up scan when a grant is attached and queues what it finds', async () => {
    const k = make();
    const path = await k.pushNote();
    k.mem.put(path, `${k.mem.text(path)}\nedited\n`);
    k.mem.put('Fresh.md', 'new\n');
    k.svc.attach(k.grant);
    await k.flush();
    const { events, remaining } = await take(k);
    expect(events.map((e) => e.kind).sort()).toEqual(['changed', 'new']);
    expect(remaining).toBe(0);
    expect(k.ready.count).toBeGreaterThan(0);
    expect(events.every((e) => /^[0-9a-f-]{36}$/.test(e.eventId))).toBe(true);
    expect(k.svc.status(k.grant.id).incoming.phase).toBe('watching');
    expect(k.svc.status(k.grant.id).incoming.lastScanAt).not.toBeNull();
  });

  it('reads a live change only after size and mtime were stable at two checks', async () => {
    const k = make();
    k.svc.attach(k.grant);
    await k.flush();
    k.mem.put('Work/Live.md', 'one\n');
    k.svc.notifyChange(k.grant.id, 'Work/Live.md');
    await k.advance(SETTLE); // first check: remembers the signature
    expect((await take(k)).events).toEqual([]);
    k.mem.put('Work/Live.md', 'one two three\n'); // still being written
    await k.advance(SETTLE);
    expect((await take(k)).events).toEqual([]);
    await k.advance(SETTLE * 2); // stable now
    const { events } = await take(k);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'new', path: 'Work/Live.md', fileText: 'one two three\n' });
  });

  it('a burst of events for one path is one report', async () => {
    const k = make();
    k.svc.attach(k.grant);
    await k.flush();
    k.mem.put('Burst.md', 'x\n');
    for (let i = 0; i < 20; i++) k.svc.notifyChange(k.grant.id, 'Burst.md');
    await k.advance(SETTLE * 4);
    expect((await take(k)).events).toHaveLength(1);
  });

  it('ignores echoes of its own writes and paths that are not notes', async () => {
    const k = make();
    k.svc.attach(k.grant);
    await k.flush();
    const path = await k.pushNote();
    k.svc.notifyChange(k.grant.id, path);
    k.svc.notifyChange(k.grant.id, '.savesphere/tmp/abc.tmp');
    k.svc.notifyChange(k.grant.id, 'photo.png');
    await k.advance(SETTLE * 4);
    expect((await take(k)).events).toEqual([]);
  });

  it('reports a deleted file only after the grace period and a second look', async () => {
    const k = make();
    const path = await k.pushNote();
    k.svc.attach(k.grant);
    await k.flush();
    k.mem.entries.delete(k.mem.abs(path));
    k.svc.notifyChange(k.grant.id, path);
    await k.advance(SETTLE + 100);
    expect((await take(k)).events).toEqual([]);
    await k.advance(GRACE + 100);
    const { events } = await take(k);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'gone', itemId: ITEM1 });
  });

  it('a file that comes back during the grace period (a save that replaces the file) is not a delete', async () => {
    const k = make();
    const path = await k.pushNote();
    k.svc.attach(k.grant);
    await k.flush();
    const text = k.mem.text(path)!;
    k.mem.entries.delete(k.mem.abs(path));
    k.svc.notifyChange(k.grant.id, path);
    await k.advance(SETTLE + 100);
    k.mem.put(path, text);
    k.svc.notifyChange(k.grant.id, path);
    await k.advance(GRACE * 3);
    expect((await take(k)).events).toEqual([]);
  });

  it('a rename (delete then create) is one renamed event and never a delete', async () => {
    const k = make();
    const path = await k.pushNote();
    k.svc.attach(k.grant);
    await k.flush();
    const text = k.mem.text(path)!;
    k.mem.entries.delete(k.mem.abs(path));
    k.mem.put('Home/Moved.md', text);
    k.svc.notifyChange(k.grant.id, path);
    k.svc.notifyChange(k.grant.id, 'Home/Moved.md');
    await k.advance(GRACE * 3);
    const { events } = await take(k);
    expect(events.map((e) => e.kind)).toEqual(['renamed']);
  });

  it('a gone event is dropped at hand-out when the world moved on', async () => {
    const k = make();
    const path = await k.pushNote();
    k.svc.attach(k.grant);
    await k.flush();
    k.mem.entries.delete(k.mem.abs(path));
    k.svc.notifyChange(k.grant.id, path);
    await k.advance(SETTLE + GRACE + 500);
    k.mem.put(path, k.journal.row(k.grant.id, ITEM1) ? 'back\n' : 'x'); // the file is back before the renderer asks
    expect((await take(k)).events).toEqual([]);
  });

  it('a taken event is offered again after two minutes, an unknown answer is a no-op and a retry waits', async () => {
    const k = make();
    k.svc.attach(k.grant);
    await k.flush();
    k.mem.put('A.md', 'a\n');
    await k.svc.rescan(k.grant.id);
    await k.flush();
    const first = await take(k);
    expect(first.events).toHaveLength(1);
    expect((await take(k)).events).toEqual([]); // taken, not answered
    await k.svc.resolve({ eventId: '00000000-0000-0000-0000-000000000000', outcome: 'ignored' });
    k.setNow(k.clock() + MIRROR_TAKEN_TIMEOUT_MS + 1000);
    const again = await take(k);
    expect(again.events.map((e) => e.eventId)).toEqual([first.events[0]!.eventId]);
    await k.svc.resolve({ eventId: again.events[0]!.eventId, outcome: 'retry' });
    expect((await take(k)).events).toEqual([]); // waits before it is offered again
    k.setNow(k.clock() + 120_000);
    expect((await take(k)).events).toHaveLength(1);
  });

  it('an answer is journaled: applied updates the row and the event is gone', async () => {
    const k = make();
    const path = await k.pushNote();
    k.mem.put(path, 'edited by hand\n');
    k.svc.attach(k.grant);
    await k.flush();
    const { events } = await take(k);
    await k.svc.resolve({ eventId: events[0]!.eventId, outcome: 'applied', itemId: ITEM1, base: 'edited by hand\n', frontMatterRaw: null });
    expect(k.journal.row(k.grant.id, ITEM1)).toMatchObject({ textHash: sha('edited by hand\n'), state: 'written', baseBody: 'edited by hand\n' });
    expect(k.svc.queued()).toBe(0);
  });

  it('hands out at most the limit and about 8 MiB of text at a time', async () => {
    const k = make();
    k.svc.attach(k.grant);
    await k.flush();
    const big = 'x'.repeat(1_500_000);
    for (let i = 0; i < 6; i++) k.svc.emit(k.grant, { grantId: k.grant.id, kind: 'new', path: `n${i}.md`, oldPath: null, itemId: null, journalState: null, fileText: big, fileHash: sha(`${i}`), baseBody: null, frontMatterRaw: null, readAt: 1 } satisfies MirrorIncomingDraft);
    const one = await take(k);
    expect(one.events).toHaveLength(2); // 3,000,000 characters each counted at two bytes
    expect(one.remaining).toBe(4);
    expect((await take(k, 1)).events).toHaveLength(1);
  });

  it('a full queue drops the newest (the next scan reports it again)', async () => {
    const k = make();
    k.svc.attach(k.grant);
    await k.flush();
    for (let i = 0; i < MIRROR_QUEUE_MAX + 5; i++) k.svc.emit(k.grant, { grantId: k.grant.id, kind: 'new', path: `n${i}.md`, oldPath: null, itemId: null, journalState: null, fileText: 'x', fileHash: sha(`${i}`), baseBody: null, frontMatterRaw: null, readAt: 1 });
    expect(k.svc.queued()).toBe(MIRROR_QUEUE_MAX);
  });

  it('detach drops the grant queue and stops everything; counts of too-large files are in the status', async () => {
    const k = make();
    k.mem.put('Big.md', new Uint8Array(2 * 1024 * 1024 + 1));
    k.svc.attach(k.grant);
    await k.flush();
    expect(k.svc.status(k.grant.id).tooLarge).toBe(1);
    k.mem.put('A.md', 'a\n');
    k.svc.rescan(k.grant.id);
    await k.flush();
    k.svc.detach(k.grant.id);
    expect(k.svc.queued()).toBe(0);
    expect(k.svc.status(k.grant.id).incoming.phase).toBe('off');
    k.svc.notifyChange(k.grant.id, 'A.md');
    await k.advance(SETTLE * 5);
    expect(k.svc.queued()).toBe(0);
  });

  it('an unplugged folder shows as unavailable and is retried', async () => {
    const k = make();
    k.mem.entries.delete(k.mem.root);
    k.svc.attach(k.grant);
    await k.flush();
    expect(k.svc.status(k.grant.id).incoming).toMatchObject({ phase: 'unavailable', lastError: 'folder-unavailable' });
  });

  it('an Agent that is down is a closed error, not a crash', async () => {
    const k = make();
    k.journal.behaviour.down = true;
    k.mem.put('A.md', 'a\n');
    k.svc.attach(k.grant);
    await k.flush();
    expect(k.svc.status(k.grant.id).incoming.lastError).toBe('agent-unavailable');
  });
});
