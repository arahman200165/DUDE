import { describe, expect, it } from 'vitest';
import { createCaptureEngine, CaptureRootUnavailableError, CaptureUnavailableError } from './capture-engine';
import type { CaptureFolderRef, RunContext } from './capture-engine';
import { createFakePort, createMemFs } from './capture-test-kit';

const ROOT = process.platform === 'win32' ? 'C:\\watch\\docs' : '/watch/docs';
const settings = (over: Partial<CaptureFolderRef['settings']> = {}): CaptureFolderRef['settings'] => ({ enabled: true, include: [], exclude: [], maxFileBytes: 1_000_000, ...over });
const folder = (over: Partial<CaptureFolderRef['settings']> = {}): CaptureFolderRef => ({ id: 'f1', root: ROOT, settings: settings(over) });
const ctx = (): RunContext => ({ signal: new AbortController().signal });

function setup(over: Partial<CaptureFolderRef['settings']> = {}, options: { batchSize?: number; concurrency?: number } = {}) {
  const mem = createMemFs(ROOT);
  const fake = createFakePort();
  let yields = 0;
  const engine = createCaptureEngine({ fs: mem.fs, port: fake.port, yieldNow: async () => { yields += 1; }, ...options });
  return { mem, fake, engine, ref: folder(over), yields: () => yields };
}

describe('baseline first, never an automatic import', () => {
  it('records existing files as baseline and sends nothing; a later reconcile with no change sends nothing', async () => {
    const { mem, fake, engine, ref } = setup();
    mem.add('a.md', { text: '# a' });
    mem.add('sub/b.pdf');
    const summary = await engine.baseline(ref, ctx());
    expect(summary).toMatchObject({ baseline: 2, complete: true });
    expect(fake.captures).toHaveLength(0);
    expect(fake.row('f1', 'a.md')?.outcome).toBe('baseline');
    expect((await engine.reconcile(ref, ctx())).captured).toBe(0);
    expect(fake.captures).toHaveLength(0);
    expect(mem.stats.readFile + mem.stats.hashFile).toBe(0);
  });
});

describe('reconcile: new files, versions, identical content', () => {
  it('captures a new .md as a note with its text and any other file as a file item', async () => {
    const { mem, fake, engine, ref } = setup();
    await engine.baseline(ref, ctx());
    mem.add('Plan.md', { text: '# plan\nbody' });
    mem.add('scan.pdf', { size: 5000 });
    const summary = await engine.reconcile(ref, ctx());
    expect(summary.captured).toBe(2);
    const note = fake.captures.find((c) => c.relPath === 'Plan.md');
    const file = fake.captures.find((c) => c.relPath === 'scan.pdf');
    expect(note).toMatchObject({ kind: 'note', text: '# plan\nbody', title: 'Plan', previousHash: null });
    expect(file).toMatchObject({ kind: 'file', previousHash: null });
    expect(file?.text).toBeUndefined();
    expect(fake.row('f1', 'Plan.md')).toMatchObject({ outcome: 'captured', capturedKey: expect.any(String) });
  });

  it('a changed file is sent again with its previous hash and journaled new-version; the same bytes with a new mtime are not sent', async () => {
    const { mem, fake, engine, ref } = setup();
    await engine.baseline(ref, ctx());
    mem.add('n.md', { text: 'one' });
    await engine.reconcile(ref, ctx());
    const first = fake.captures[0]?.contentHash;
    mem.edit('n.md', { text: 'two', mtimeMs: 5_000 });
    expect((await engine.reconcile(ref, ctx())).newVersions).toBe(1);
    expect(fake.captures[1]).toMatchObject({ previousHash: first, text: 'two' });
    expect(fake.row('f1', 'n.md')?.outcome).toBe('new-version');
    mem.edit('n.md', { mtimeMs: 9_000 });
    const same = await engine.reconcile(ref, ctx());
    expect(same).toMatchObject({ unchanged: 1, newVersions: 0, captured: 0 });
    expect(fake.captures).toHaveLength(2);
  });

  it('a baseline file that is edited later is captured as a first capture (nothing to compare with), not as an import of the old file', async () => {
    const { mem, fake, engine, ref } = setup();
    mem.add('old.md', { text: 'was here' });
    await engine.baseline(ref, ctx());
    mem.edit('old.md', { text: 'now edited', mtimeMs: 7_000 });
    await engine.reconcile(ref, ctx());
    expect(fake.captures).toHaveLength(1);
    expect(fake.captures[0]).toMatchObject({ previousHash: null, text: 'now edited' });
  });
});

describe('limits, links and filters', () => {
  it('an over-limit file is journaled skipped (size-limit) and never opened', async () => {
    const { mem, fake, engine, ref } = setup({ maxFileBytes: 2048 });
    await engine.baseline(ref, ctx());
    mem.add('huge.iso', { size: 5_000_000 });
    const summary = await engine.reconcile(ref, ctx());
    expect(summary.skipped).toBe(1);
    expect(fake.row('f1', 'huge.iso')).toMatchObject({ outcome: 'skipped', reason: 'size-limit' });
    expect(mem.stats.hashFile + mem.stats.readFile).toBe(0);
    expect(fake.captures).toHaveLength(0);
  });

  it('a raised limit is picked up at the next reconcile', async () => {
    const { mem, fake, engine } = setup();
    await engine.baseline(folder(), ctx());
    mem.add('big.bin', { size: 5000 });
    await engine.reconcile(folder({ maxFileBytes: 2048 }), ctx());
    expect(fake.captures).toHaveLength(0);
    await engine.reconcile(folder({ maxFileBytes: 10_000 }), ctx());
    expect(fake.captures).toHaveLength(1);
  });

  it('a link is journaled skipped (link) and never read or followed', async () => {
    const { mem, fake, engine, ref } = setup();
    await engine.baseline(ref, ctx());
    const dirReads = mem.stats.readdir;
    mem.add('outside.lnk', { kind: 'link' });
    mem.add('linked-dir', { kind: 'link' });
    const summary = await engine.reconcile(ref, ctx());
    expect(summary.skipped).toBe(2);
    expect(fake.row('f1', 'outside.lnk')).toMatchObject({ outcome: 'skipped', reason: 'link' });
    expect(mem.stats.hashFile + mem.stats.readFile).toBe(0);
    expect(mem.stats.readdir - dirReads).toBe(1);
  });

  it('honours include and exclude globs, the temp-file names and the default excluded folders; an empty file is skipped', async () => {
    const { mem, fake, engine } = setup();
    const ref = folder({ include: ['**/*.md', '*.pdf'], exclude: ['drafts/**'] });
    await engine.baseline(ref, ctx());
    for (const rel of ['a.md', 'sub/b.md', 'c.pdf', 'd.txt', 'drafts/e.md', '~$f.md', 'g.md.tmp', 'node_modules/x/h.md', '.git/i.md']) mem.add(rel, { text: 'text' });
    mem.add('empty.md', { size: 0, text: '' });
    await engine.reconcile(ref, ctx());
    expect(fake.captures.map((c) => c.relPath).sort()).toEqual(['a.md', 'c.pdf', 'sub/b.md']);
    expect(fake.row('f1', 'empty.md')).toMatchObject({ outcome: 'skipped', reason: 'empty' });
  });
});

describe('settling and failures', () => {
  it('a file that changes while it is being read is not captured and is looked at again', async () => {
    const { mem, fake, engine, ref } = setup();
    await engine.baseline(ref, ctx());
    mem.add('writing.docx', { size: 4000 });
    mem.hooks.afterHash = () => { mem.edit('writing.docx', { mtimeMs: 2_000, size: 4100 }); mem.hooks.afterHash = undefined; };
    const first = await engine.reconcile(ref, ctx());
    expect(first.retry).toBe(1);
    expect(fake.captures).toHaveLength(0);
    expect(fake.row('f1', 'writing.docx')).toBeUndefined();
    await engine.reconcile(ref, ctx());
    expect(fake.captures).toHaveLength(1);
  });

  it('a locked file is journaled failed (locked) and captured at a later reconcile', async () => {
    const { mem, fake, engine, ref } = setup();
    await engine.baseline(ref, ctx());
    mem.add('locked.xlsx', { size: 300 });
    mem.hooks.failRead = () => 'locked';
    expect((await engine.reconcile(ref, ctx())).retry).toBe(1);
    expect(fake.row('f1', 'locked.xlsx')).toMatchObject({ outcome: 'failed', reason: 'locked' });
    mem.hooks.failRead = undefined;
    await engine.reconcile(ref, ctx());
    expect(fake.captures).toHaveLength(1);
    expect(fake.row('f1', 'locked.xlsx')?.outcome).toBe('captured');
  });

  it('maps the Agent refusals to journal rows and retries a full queue', async () => {
    const { mem, fake, engine, ref } = setup();
    await engine.baseline(ref, ctx());
    mem.add('a.bin', { size: 50 });
    fake.behaviour.captureError = 'too-large';
    await engine.reconcile(ref, ctx());
    expect(fake.row('f1', 'a.bin')).toMatchObject({ outcome: 'skipped', reason: 'size-limit' });
    mem.remove('a.bin');
    mem.add('q.bin', { size: 60 });
    fake.behaviour.captureError = 'queue-full';
    expect((await engine.reconcile(ref, ctx())).retry).toBe(1);
    expect(fake.row('f1', 'q.bin')).toBeUndefined();
  });

  it('stops with a closed error when the Agent cannot be reached, and nothing is journaled as captured', async () => {
    const { mem, fake, engine, ref } = setup();
    await engine.baseline(ref, ctx());
    mem.add('a.bin', { size: 50 });
    fake.behaviour.down = true;
    await expect(engine.reconcile(ref, ctx())).rejects.toBeInstanceOf(CaptureUnavailableError);
    fake.behaviour.down = false;
    expect(fake.row('f1', 'a.bin')).toBeUndefined();
    await engine.reconcile(ref, ctx());
    expect(fake.captures).toHaveLength(1);
  });
});

describe('deleted files are journaled gone and nothing else', () => {
  it('marks gone, captures nothing, and does not touch the other rows', async () => {
    const { mem, fake, engine, ref } = setup();
    mem.add('keep.md', { text: 'k' });
    mem.add('drop.md', { text: 'd' });
    await engine.baseline(ref, ctx());
    mem.remove('drop.md');
    const summary = await engine.reconcile(ref, ctx());
    expect(summary.gone).toBe(1);
    expect(fake.row('f1', 'drop.md')?.outcome).toBe('gone');
    expect(fake.row('f1', 'keep.md')?.outcome).toBe('baseline');
    expect(fake.captures).toHaveLength(0);
  });

  it('an unreadable root is an error and marks nothing gone; a walk that sees no file at all marks nothing gone', async () => {
    const { mem, fake, engine, ref } = setup();
    mem.add('a.md', { text: 'a' });
    await engine.baseline(ref, ctx());
    mem.hooks.rootDown = true;
    await expect(engine.reconcile(ref, ctx())).rejects.toBeInstanceOf(CaptureRootUnavailableError);
    mem.hooks.rootDown = false;
    mem.remove('a.md');
    const empty = await engine.reconcile(ref, ctx());
    expect(empty.gone).toBe(0);
    expect(fake.row('f1', 'a.md')?.outcome).toBe('baseline');
  });

  it('a live deletion is journaled gone', async () => {
    const { mem, fake, engine, ref } = setup();
    mem.add('a.md', { text: 'a' });
    await engine.baseline(ref, ctx());
    mem.remove('a.md');
    expect(await engine.processPath(ref, 'a.md')).toEqual({ kind: 'gone' });
    expect(fake.row('f1', 'a.md')?.outcome).toBe('gone');
    expect(await engine.processPath(ref, 'a.md')).toEqual({ kind: 'ignored' });
  });
});

describe('processPath', () => {
  it('captures one settled change, ignores excluded names and directories', async () => {
    const { mem, fake, engine, ref } = setup();
    await engine.baseline(ref, ctx());
    mem.add('live.md', { text: 'live' });
    mem.add('~$live.md', { text: 'x' });
    expect(await engine.processPath(ref, 'live.md')).toEqual({ kind: 'done' });
    expect(await engine.processPath(ref, '~$live.md')).toEqual({ kind: 'ignored' });
    expect(await engine.processPath(ref, 'nothing-here')).toEqual({ kind: 'ignored' });
    expect(fake.captures.map((c) => c.relPath)).toEqual(['live.md']);
    expect(await engine.processPath(ref, 'live.md')).toEqual({ kind: 'done' });
    expect(fake.captures).toHaveLength(1);
  });
});

describe('existing files: preview and import', () => {
  it('the preview counts and changes nothing; the import sends exactly those files once', async () => {
    const { mem, fake, engine, ref } = setup({ maxFileBytes: 4096 });
    mem.add('a.md', { text: 'aa' });
    mem.add('b.pdf', { size: 2000 });
    mem.add('c.iso', { size: 9000 });
    mem.add('l.lnk', { kind: 'link' });
    await engine.baseline(ref, ctx());
    const before = [...fake.journal.values()].map((r) => r.outcome).join();
    const preview = await engine.previewExisting(ref, ctx());
    expect(preview).toMatchObject({ files: 2, bytes: 2002, noteFiles: 1, skippedTooLarge: 1, truncated: false });
    expect(preview.samples.sort()).toEqual(['a.md', 'b.pdf']);
    expect(fake.captures).toHaveLength(0);
    expect([...fake.journal.values()].map((r) => r.outcome).join()).toBe(before);
    const result = await engine.importExisting(ref, ctx(), 2);
    expect(result).toMatchObject({ submitted: 2, complete: true });
    expect(fake.captures).toHaveLength(2);
    expect((await engine.previewExisting(ref, ctx())).files).toBe(0);
    expect((await engine.importExisting(ref, ctx(), 0)).submitted).toBe(0);
  });

  it('the preview says truncated past its limit', async () => {
    const mem = createMemFs(ROOT);
    const fake = createFakePort();
    const engine = createCaptureEngine({ fs: mem.fs, port: fake.port, yieldNow: async () => undefined, previewLimit: 10 });
    for (let i = 0; i < 30; i += 1) mem.add(`f${i}.txt`);
    const preview = await engine.previewExisting(folder(), ctx());
    expect(preview.truncated).toBe(true);
    expect(preview.files).toBe(10);
  });
});

describe('scale: about 5,000 files', () => {
  const TOTAL = 5000;
  function populate(mem: ReturnType<typeof createMemFs>): void {
    for (let i = 0; i < TOTAL; i += 1) mem.add(`d${i % 50}/f${i}.${i % 5 === 0 ? 'md' : 'bin'}`, i % 5 === 0 ? { text: `note ${i}` } : { size: 100 + i });
  }

  it('baseline and a reconcile with 200 changes are batched (at most 200 per lookup), yielding, and concurrency-limited', async () => {
    const { mem, fake, engine, ref, yields } = setup({}, { concurrency: 3 });
    populate(mem);
    const base = await engine.baseline(ref, ctx());
    expect(base).toMatchObject({ baseline: TOTAL, complete: true });
    expect(Math.max(...fake.calls.lookup)).toBeLessThanOrEqual(200);
    expect(Math.max(...fake.calls.record)).toBeLessThanOrEqual(200);
    expect(yields()).toBeGreaterThanOrEqual(TOTAL / 200);
    expect(fake.captures).toHaveLength(0);

    for (let i = 0; i < 100; i += 1) mem.edit(`d${(i * 5) % 50}/f${i * 5}.md`, { text: `edited ${i}`, mtimeMs: 9_999 });
    for (let i = 0; i < 100; i += 1) mem.add(`new/n${i}.bin`, { size: 500 + i });
    mem.remove('d1/f1.bin');
    const summary = await engine.reconcile(ref, ctx());
    expect(summary).toMatchObject({ captured: 200, newVersions: 0, complete: true, gone: 1 });
    expect(fake.captures).toHaveLength(200);
    expect(mem.stats.maxActiveHash).toBeLessThanOrEqual(3);
    expect(mem.stats.hashFile + mem.stats.readFile).toBeLessThanOrEqual(200);
  });

  it('a scan stopped part way returns a cursor and the resumed scan finishes the rest without repeating a file', async () => {
    const { mem, fake, engine, ref } = setup();
    populate(mem);
    const abort = new AbortController();
    let batches = 0;
    const first = await engine.baseline(ref, { signal: abort.signal, onProgress: () => { batches += 1; if (batches === 3) abort.abort(); } });
    expect(first.complete).toBe(false);
    expect(first.cursor?.dirs.length).toBeGreaterThan(0);
    expect(fake.journal.size).toBeGreaterThan(0);
    expect(fake.journal.size).toBeLessThan(TOTAL);
    const second = await engine.baseline(ref, ctx(), first.cursor);
    expect(second.complete).toBe(true);
    expect(fake.journal.size).toBe(TOTAL);
    expect(first.baseline + second.baseline).toBe(TOTAL);
  });
});
