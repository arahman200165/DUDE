import { describe, expect, it } from 'vitest';
import { createCaptureEngine } from './capture-engine';
import type { CaptureFolderRef } from './capture-engine';
import { createCaptureService, LIVE_RETRY_MS, SETTLE_MS } from './capture-service';
import { createFakePort, createMemFs } from './capture-test-kit';

const ROOT = process.platform === 'win32' ? 'C:\\watch\\live' : '/watch/live';
const REF: CaptureFolderRef = { id: 'f1', root: ROOT, settings: { enabled: true, include: [], exclude: [], maxFileBytes: 1_000_000 } };

async function flush(): Promise<void> { for (let i = 0; i < 30; i += 1) await new Promise<void>((resolve) => setImmediate(resolve)); }

function setup() {
  const mem = createMemFs(ROOT);
  const fake = createFakePort();
  let clock = 100_000;
  const timers: Array<{ at: number; fn: () => void; handle: number; live: boolean }> = [];
  let nextHandle = 1;
  const persisted: Array<{ baselineAt?: string; lastScanAt?: string }> = [];
  const service = createCaptureService({
    engine: createCaptureEngine({ fs: mem.fs, port: fake.port, yieldNow: async () => undefined }), port: fake.port, fs: mem.fs,
    persist: async (_id, patch) => { persisted.push(patch); }, onChange: () => undefined, now: () => clock,
    setTimer: (fn, ms) => { const handle = nextHandle++; timers.push({ at: clock + ms, fn, handle, live: true }); return handle; },
    clearTimer: (h) => { const t = timers.find((x) => x.handle === h); if (t) t.live = false; },
  });
  async function advance(ms: number): Promise<void> {
    const target = clock + ms;
    for (;;) {
      const due = timers.filter((t) => t.live && t.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      due.live = false;
      clock = Math.max(clock, due.at);
      due.fn();
      await flush();
    }
    clock = target;
  }
  return { mem, fake, service, persisted, advance, now: () => clock };
}

describe('start: baseline first, catch-up afterwards', () => {
  it('the first start records existing files as baseline and persists baselineAt; a later start captures what changed while DUDE-DevTools was closed', async () => {
    const t = setup();
    t.mem.add('old.md', { text: 'old' });
    t.service.attach(REF, { baselineDone: false });
    await flush();
    expect(t.fake.captures).toHaveLength(0);
    expect(t.persisted.some((p) => p.baselineAt)).toBe(true);
    expect(t.persisted.some((p) => p.lastScanAt)).toBe(true);
    await t.service.detach('f1');
    t.mem.add('while-closed.md', { text: 'new' });
    t.mem.edit('old.md', { text: 'old, edited', mtimeMs: 50_000 });
    t.service.attach(REF, { baselineDone: true });
    await flush();
    expect(t.fake.captures.map((c) => c.relPath).sort()).toEqual(['old.md', 'while-closed.md']);
    expect(t.service.status('f1', true)).toMatchObject({ phase: 'idle', lastError: null });
  });

  it('a start while the Agent is down reports a closed error, retries later and then succeeds', async () => {
    const t = setup();
    t.mem.add('a.md', { text: 'a' });
    t.fake.behaviour.down = true;
    t.service.attach(REF, { baselineDone: false });
    await flush();
    expect(t.service.status('f1', true).lastError).toBe('agent-unavailable');
    t.fake.behaviour.down = false;
    await t.advance(31_000);
    expect(t.service.status('f1', true).lastError).toBeNull();
    expect(t.persisted.some((p) => p.baselineAt)).toBe(true);
  });
});

describe('writes settle before capture', () => {
  it('waits while the file is still changing, then captures it once it is stable', async () => {
    const t = setup();
    t.service.attach(REF, { baselineDone: true });
    await flush();
    t.mem.add('big.docx', { size: 1000, mtimeMs: t.now() });
    t.service.notifyChange(REF, 'big.docx');
    await t.advance(SETTLE_MS);
    t.mem.edit('big.docx', { size: 2000, mtimeMs: t.now() });
    t.service.notifyChange(REF, 'big.docx');
    await t.advance(SETTLE_MS);
    expect(t.fake.captures).toHaveLength(0);
    await t.advance(SETTLE_MS * 3);
    expect(t.fake.captures).toHaveLength(1);
    expect(t.fake.captures[0]).toMatchObject({ relPath: 'big.docx', kind: 'file' });
    await t.advance(60_000);
    expect(t.fake.captures).toHaveLength(1);
  });

  it('a burst of changes to one path is one capture', async () => {
    const t = setup();
    t.service.attach(REF, { baselineDone: true });
    await flush();
    t.mem.add('n.md', { text: 'x', mtimeMs: 1 });
    for (let i = 0; i < 20; i += 1) t.service.notifyChange(REF, 'n.md');
    await t.advance(SETTLE_MS * 4);
    expect(t.fake.captures).toHaveLength(1);
  });

  it('ignores excluded names, retries a locked file on the back-off, and records a deleted file as gone', async () => {
    const t = setup();
    t.mem.add('a.md', { text: 'a', mtimeMs: 1 });
    t.service.attach(REF, { baselineDone: false });
    await flush();
    t.mem.add('~$a.md', { text: 'junk', mtimeMs: 1 });
    t.service.notifyChange(REF, '~$a.md');
    t.mem.add('b.md', { text: 'b', mtimeMs: 1 });
    t.mem.hooks.failRead = () => 'locked';
    t.service.notifyChange(REF, 'b.md');
    await t.advance(SETTLE_MS * 3);
    expect(t.fake.captures).toHaveLength(0);
    t.mem.hooks.failRead = undefined;
    await t.advance(LIVE_RETRY_MS[0] as number + 1000);
    expect(t.fake.captures.map((c) => c.relPath)).toEqual(['b.md']);
    t.mem.remove('a.md');
    t.service.notifyChange(REF, 'a.md');
    await t.advance(SETTLE_MS * 3);
    expect(t.fake.row('f1', 'a.md')?.outcome).toBe('gone');
  });
});

describe('status and detach', () => {
  it('counts come from the journal; detach stops everything and forget clears the folder rows only', async () => {
    const t = setup();
    t.mem.add('a.md', { text: 'a' });
    t.service.attach(REF, { baselineDone: false });
    await flush();
    const status = await t.service.freshStatus('f1', true);
    expect(status).toMatchObject({ enabled: true, existingNotImported: 1, captured: 0, skipped: 0 });
    await t.service.detach('f1', { forget: true });
    expect(t.fake.journal.size).toBe(0);
    expect(t.service.has('f1')).toBe(false);
    expect(t.service.status('f1', true).phase).toBe('unavailable');
    expect(t.service.status('f1', false).phase).toBe('off');
  });
});
