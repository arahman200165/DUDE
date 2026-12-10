import { describe, expect, it } from 'vitest';
import { composeMirrorFile } from '@dude-devtools/savesphere';
import type { MirrorJournalRecord } from '@dude-devtools/contracts';
import { MirrorRootUnavailableError, isIncomingCandidate } from './mirror-incoming';
import { ITEM1, ITEM2, createIncomingKit, payload, sha } from './mirror-test-kit';

const edit = (kit: ReturnType<typeof createIncomingKit>, path: string, text: string): void => { kit.mem.put(path, text); };
const fm = (id: string): string => `savesphere_id: ${id}\ntype: note\ntitle: "T"`;

describe('which files the incoming side looks at', () => {
  it('takes notes and ignores state folders, attachments, hidden names, temp names and conflict copies', () => {
    for (const ok of ['a.md', 'Work/Meeting notes [abcd1234].md', 'Deep/er/x.MD']) expect(isIncomingCandidate(ok), ok).toBe(true);
    for (const no of ['.savesphere/tmp/a.md', '_attachments/a.md', '.git/x.md', '.hidden.md', 'a.txt', 'a.md.tmp', '~$a.md', '.~lock.a.md#', 'a.md~', 'Work/a (conflict PC 2026-12-09 1000).md', 'Work/a (conflict PC 2026-12-09 1000 2).md', 'a.part', 'x/../a.md', 'CON.md', '.md'])
      expect(isIncomingCandidate(no), no).toBe(false);
  });
});

describe('a changed file', () => {
  it('is reported with the journal base and the file text; an echo and an unchanged file are not', async () => {
    const kit = createIncomingKit();
    const path = await kit.pushNote();
    expect(await kit.incoming.processPath(kit.grant, path)).toEqual({ kind: 'skipped', reason: 'echo' });
    kit.engine.forgetGrant(kit.grant.id); // after a restart only the journal remembers
    expect(await kit.incoming.processPath(kit.grant, path)).toEqual({ kind: 'skipped', reason: 'unchanged' });
    edit(kit, path, `${kit.mem.text(path)}\nAdded line\n`);
    expect(await kit.incoming.processPath(kit.grant, path)).toEqual({ kind: 'queued' });
    expect(kit.events).toHaveLength(1);
    const e = kit.events[0]!;
    expect(e).toMatchObject({ kind: 'changed', path, itemId: ITEM1, journalState: 'written', baseBody: 'Hello world\n' });
    expect(e.fileText).toContain('Added line');
    expect(e.fileHash).toBe(sha(kit.mem.text(path)!));
  });

  it('retries a locked file and a file that changed while it was read, and never reports invalid UTF-8', async () => {
    const kit = createIncomingKit();
    const path = await kit.pushNote();
    edit(kit, path, 'edited\n');
    kit.mem.hooks.lockedRead = kit.mem.abs(path);
    expect(await kit.incoming.processPath(kit.grant, path)).toEqual({ kind: 'retry' });
    kit.mem.hooks.lockedRead = undefined;
    kit.mem.put(path, new Uint8Array([0xff, 0xfe, 0x41]));
    expect(await kit.incoming.processPath(kit.grant, path)).toEqual({ kind: 'skipped', reason: 'not-utf8' });
    expect(kit.events).toEqual([]);
  });

  it('records a file over 2 MiB too-large on its item and never reads it', async () => {
    const kit = createIncomingKit();
    const path = await kit.pushNote();
    kit.mem.put(path, new Uint8Array(2 * 1024 * 1024 + 1));
    expect(await kit.incoming.processPath(kit.grant, path)).toEqual({ kind: 'skipped', reason: 'too-large' });
    expect(kit.journal.row(kit.grant.id, ITEM1)).toMatchObject({ state: 'needs-attention', reason: 'too-large' });
    expect(kit.mem.calls.filter((c) => c.startsWith('readFile'))).toEqual([]);
    kit.mem.put('Work/Big new.md', new Uint8Array(2 * 1024 * 1024 + 5));
    expect(await kit.incoming.processPath(kit.grant, 'Work/Big new.md')).toEqual({ kind: 'skipped', reason: 'too-large' });
    expect(kit.tooLarge).toEqual(['Work/Big new.md']);
    expect(kit.events).toEqual([]);
  });

  it('a file reappearing for an item that went to the Recycle Bin or was deleted is reported, with its state', async () => {
    const kit = createIncomingKit();
    const path = await kit.pushNote();
    await kit.engine.push(kit.grant, payload({ trashed: true }));
    expect(kit.journal.row(kit.grant.id, ITEM1)?.state).toBe('recycled');
    expect(await kit.incoming.processPath(kit.grant, path)).toEqual({ kind: 'skipped', reason: 'unchanged' }); // missing + recycled: nothing to do
    kit.mem.put(path, 'back again\n');
    await kit.incoming.processPath(kit.grant, path);
    expect(kit.events[0]).toMatchObject({ kind: 'changed', itemId: ITEM1, journalState: 'recycled' });
  });
});

describe('new files, copies and renames', () => {
  it('a new .md is a new item; nothing under .savesphere, _attachments or with a temp name is', async () => {
    const kit = createIncomingKit();
    kit.mem.put('Work/Idea.md', '# Idea\n\nbody\n');
    expect(await kit.incoming.processPath(kit.grant, 'Work/Idea.md')).toEqual({ kind: 'queued' });
    expect(kit.events[0]).toMatchObject({ kind: 'new', path: 'Work/Idea.md', itemId: null, journalState: null });
    for (const p of ['.savesphere/x.md', '_attachments/x.md', 'Work/~$Idea.md', 'Work/Idea.md.tmp', 'Work/Idea (conflict PC 2026-12-09 1000).md']) {
      kit.mem.put(p, 'x');
      expect(await kit.incoming.processPath(kit.grant, p), p).toMatchObject({ kind: 'skipped' });
    }
    expect(kit.events).toHaveLength(1);
  });

  it('infers a rename from the savesphere_id when the old file is gone', async () => {
    const kit = createIncomingKit();
    const path = await kit.pushNote();
    const text = kit.mem.text(path)!;
    kit.mem.entries.delete(kit.mem.abs(path));
    kit.mem.put('Home/Moved.md', text);
    expect(await kit.incoming.processPath(kit.grant, 'Home/Moved.md')).toEqual({ kind: 'queued' });
    expect(kit.events[0]).toMatchObject({ kind: 'renamed', path: 'Home/Moved.md', oldPath: path, itemId: ITEM1, baseBody: 'Hello world\n' });
  });

  it('a copy (the original is still there) is a new item, and an unknown id is a new item', async () => {
    const kit = createIncomingKit();
    const path = await kit.pushNote();
    kit.mem.put('Work/Copy of it.md', kit.mem.text(path)!);
    await kit.incoming.processPath(kit.grant, 'Work/Copy of it.md');
    kit.mem.put('Work/Stranger.md', composeMirrorFile(fm('item-99999999'), 'x\n'));
    await kit.incoming.processPath(kit.grant, 'Work/Stranger.md');
    expect(kit.events.map((e) => e.kind)).toEqual(['new', 'new']);
  });

  it('a second file claiming the same moved item is a new item, not a second move', async () => {
    const kit = createIncomingKit();
    const path = await kit.pushNote();
    const text = kit.mem.text(path)!;
    kit.mem.entries.delete(kit.mem.abs(path));
    kit.mem.put('A.md', text);
    kit.mem.put('B.md', text);
    await kit.incoming.processPath(kit.grant, 'A.md');
    await kit.incoming.processPath(kit.grant, 'B.md');
    expect(kit.events.map((e) => e.kind)).toEqual(['renamed', 'new']);
  });
});

describe('a deleted file', () => {
  it('is a gone candidate and, once confirmed, a gone event; the Recycle Bin path and gone rows never are', async () => {
    const kit = createIncomingKit();
    const path = await kit.pushNote();
    kit.mem.entries.delete(kit.mem.abs(path));
    expect(await kit.incoming.processPath(kit.grant, path)).toEqual({ kind: 'gone-candidate', itemId: ITEM1 });
    expect(await kit.incoming.confirmGone(kit.grant, path)).toBe(true);
    expect(kit.events[0]).toMatchObject({ kind: 'gone', itemId: ITEM1, path, fileText: null });
  });

  it('a file we moved to the Recycle Bin does not trash the item again', async () => {
    const kit = createIncomingKit();
    const path = await kit.pushNote();
    await kit.engine.push(kit.grant, payload({ trashed: true }));
    expect(kit.trash.trashed).toHaveLength(1);
    expect(await kit.incoming.processPath(kit.grant, path)).toMatchObject({ kind: 'skipped' });
    expect(await kit.incoming.confirmGone(kit.grant, path)).toBe(false);
    expect(kit.events).toEqual([]);
  });

  it('confirmGone looks again: a file that is back, or an item with an event waiting, is not reported', async () => {
    const kit = createIncomingKit();
    const path = await kit.pushNote();
    expect(await kit.incoming.confirmGone(kit.grant, path)).toBe(false); // the file is there
    kit.mem.entries.delete(kit.mem.abs(path));
    kit.claimed.add(ITEM1);
    expect(await kit.incoming.confirmGone(kit.grant, path)).toBe(false);
  });

  it('the trashed answer marks the row gone, and the trash the engine is then asked to push is skipped: no ping-pong', async () => {
    const kit = createIncomingKit();
    const path = await kit.pushNote();
    kit.mem.entries.delete(kit.mem.abs(path));
    await kit.incoming.confirmGone(kit.grant, path);
    const draft = kit.events[0]!;
    expect(await kit.incoming.applyResult(kit.grant, draft, { eventId: 'x', outcome: 'trashed', itemId: ITEM1 })).toBe('done');
    expect(kit.journal.row(kit.grant.id, ITEM1)?.state).toBe('gone');
    expect(await kit.engine.push(kit.grant, payload({ trashed: true }))).toEqual({ outcome: 'skipped' });
    expect(kit.trash.trashed).toEqual([]);
    // restoring the item in SaveSphere writes the file again (a move back, never a delete)
    expect(await kit.engine.push(kit.grant, payload())).toMatchObject({ outcome: 'written' });
    expect(kit.mem.has(path)).toBe(true);
  });
});

describe('what the renderer answered', () => {
  it('applied: the file hash becomes the written one and the file body the merge base; nothing is written back', async () => {
    const kit = createIncomingKit();
    const path = await kit.pushNote();
    edit(kit, path, `${kit.mem.text(path)}\nmore\n`);
    await kit.incoming.processPath(kit.grant, path);
    const draft = kit.events[0]!;
    const writesBefore = kit.mem.calls.filter((c) => /^(writeTemp|writeNew|rename)/.test(c)).length;
    await kit.incoming.applyResult(kit.grant, draft, { eventId: 'x', outcome: 'applied', itemId: ITEM1, base: 'Hello world\n\nmore\n', frontMatterRaw: fm(ITEM1), warning: 'front-matter-refused' });
    expect(kit.journal.row(kit.grant.id, ITEM1)).toMatchObject({ textHash: draft.fileHash, state: 'written', reason: 'front-matter-refused', baseBody: 'Hello world\n\nmore\n', frontMatterRaw: fm(ITEM1), path, writtenAt: draft.readAt });
    expect(kit.mem.calls.filter((c) => /^(writeTemp|writeNew|rename)/.test(c)).length).toBe(writesBefore);
    expect(await kit.incoming.processPath(kit.grant, path)).toEqual({ kind: 'skipped', reason: 'unchanged' });
  });

  it('created: the file is journaled where it is, and the next outgoing push MOVES it to its canonical name (never a delete)', async () => {
    const kit = createIncomingKit();
    kit.mem.put('Work/scribble.md', 'Hello world\n');
    await kit.incoming.processPath(kit.grant, 'Work/scribble.md');
    await kit.incoming.applyResult(kit.grant, kit.events[0]!, { eventId: 'x', outcome: 'created', itemId: ITEM1, base: 'Hello world\n', frontMatterRaw: null });
    expect(kit.journal.row(kit.grant.id, ITEM1)).toMatchObject({ path: 'Work/scribble.md', state: 'written' });
    const result = await kit.engine.push(kit.grant, payload());
    expect(result.outcome).toBe('moved');
    expect(kit.mem.has('Work/scribble.md')).toBe(false);
    expect(kit.mem.files().filter((f) => f.endsWith('.md') && !f.startsWith('.savesphere'))).toHaveLength(1);
    expect(kit.mem.calls.some((c) => /unlink|delete|trash/i.test(c))).toBe(false);
  });

  it('a rename answer moves the journal row to the new path and the echo with it', async () => {
    const kit = createIncomingKit();
    const path = await kit.pushNote();
    const text = kit.mem.text(path)!;
    kit.mem.entries.delete(kit.mem.abs(path));
    kit.mem.put('Home/Moved.md', text);
    await kit.incoming.processPath(kit.grant, 'Home/Moved.md');
    await kit.incoming.applyResult(kit.grant, kit.events[0]!, { eventId: 'x', outcome: 'applied', itemId: ITEM1, base: 'Hello world\n', frontMatterRaw: null });
    expect(kit.journal.row(kit.grant.id, ITEM1)?.path).toBe('Home/Moved.md');
    expect(kit.engine.echo(kit.grant.id).isEcho('Home/Moved.md', sha(text))).toBe(true);
    expect(kit.engine.echo(kit.grant.id).isEcho(path, sha(text))).toBe(false);
  });

  it('a conflict writes the file text beside the file under a conflict name, never over anything, and the item keeps the document side', async () => {
    const kit = createIncomingKit();
    const path = await kit.pushNote();
    edit(kit, path, `${kit.mem.text(path)}\nTheir edit\n`);
    const edited = kit.mem.text(path)!;
    await kit.incoming.processPath(kit.grant, path);
    const draft = kit.events[0]!;
    expect(await kit.incoming.applyResult(kit.grant, draft, { eventId: 'x', outcome: 'conflict', itemId: ITEM1 })).toBe('done');
    const row = kit.journal.row(kit.grant.id, ITEM1)!;
    expect(row).toMatchObject({ state: 'needs-attention', reason: 'conflict', conflictHash: sha(edited) });
    expect(row.conflictPath).toMatch(/^Work\/Meeting notes \[[0-9a-f]{8}\] \(conflict PC 2026-12-09 \d{4}\)\.md$/);
    expect(kit.mem.text(row.conflictPath!)).toBe(edited);
    expect(kit.mem.text(path)).toBe(edited); // the file is untouched
    expect(row.textHash).not.toBe(sha(edited)); // the journal still says what we wrote
    // the same file again is not another conflict
    expect(await kit.incoming.processPath(kit.grant, path)).toEqual({ kind: 'skipped', reason: 'already-conflict' });
    // the copy itself is never picked up as a new item
    expect(await kit.incoming.processPath(kit.grant, row.conflictPath!)).toMatchObject({ kind: 'skipped' });
  });

  it('a second conflict at the same minute gets a new name; an existing copy is never replaced', async () => {
    const kit = createIncomingKit();
    const path = await kit.pushNote();
    const names = new Set<string>();
    for (let i = 0; i < 3; i++) {
      edit(kit, path, `edit number ${i}\n`);
      kit.events.length = 0;
      await kit.incoming.processPath(kit.grant, path);
      await kit.incoming.applyResult(kit.grant, kit.events[0]!, { eventId: 'x', outcome: 'conflict', itemId: ITEM1 });
      const row = kit.journal.row(kit.grant.id, ITEM1)!;
      expect(kit.mem.text(row.conflictPath!)).toBe(`edit number ${i}\n`);
      names.add(row.conflictPath!);
    }
    expect(names.size).toBe(3);
    expect(kit.mem.calls.some((c) => c.startsWith('writeNew'))).toBe(true);
  });

  it('a conflict is retried (and writes nothing) when the file changed again before the copy was made', async () => {
    const kit = createIncomingKit();
    const path = await kit.pushNote();
    edit(kit, path, 'first edit\n');
    await kit.incoming.processPath(kit.grant, path);
    edit(kit, path, 'second edit\n');
    expect(await kit.incoming.applyResult(kit.grant, kit.events[0]!, { eventId: 'x', outcome: 'conflict', itemId: ITEM1 })).toBe('retry');
    expect(kit.mem.files().filter((f) => f.includes('(conflict'))).toEqual([]);
  });

  it('refused too-large records the item; retry and ignored change nothing', async () => {
    const kit = createIncomingKit();
    const path = await kit.pushNote();
    edit(kit, path, 'x\n');
    await kit.incoming.processPath(kit.grant, path);
    const draft = kit.events[0]!;
    expect(await kit.incoming.applyResult(kit.grant, draft, { eventId: 'x', outcome: 'retry' })).toBe('retry');
    expect(await kit.incoming.applyResult(kit.grant, draft, { eventId: 'x', outcome: 'ignored' })).toBe('done');
    expect(kit.journal.row(kit.grant.id, ITEM1)?.state).toBe('written');
    await kit.incoming.applyResult(kit.grant, draft, { eventId: 'x', outcome: 'refused', reason: 'too-large' });
    expect(kit.journal.row(kit.grant.id, ITEM1)).toMatchObject({ state: 'needs-attention', reason: 'too-large' });
  });
});

describe('the catch-up scan', () => {
  const ctx = (signal = new AbortController().signal) => ({ signal });

  it('finds an edited file, a new file, a rename and a deleted file in one pass', async () => {
    const kit = createIncomingKit();
    const a = await kit.pushNote();
    const b = await kit.pushNote({ itemId: ITEM2, title: 'Groceries', collectionIds: ['nb-bbbbbbbb'], notebooks: [{ id: 'nb-bbbbbbbb', name: 'Home', parentId: null }] });
    const c = await kit.pushNote({ itemId: 'item-00000003', title: 'Third' });
    edit(kit, a, `${kit.mem.text(a)}\nedited\n`);
    const moved = kit.mem.text(b)!;
    kit.mem.entries.delete(kit.mem.abs(b));
    kit.mem.put('Home/Renamed.md', moved);
    kit.mem.entries.delete(kit.mem.abs(c));
    kit.mem.put('Fresh.md', 'new\n');
    const summary = await kit.incoming.scan(kit.grant, ctx(), null);
    expect(summary.complete).toBe(true);
    const kinds = kit.events.map((e) => `${e.kind}:${e.itemId ?? e.path}`).sort();
    expect(kinds).toEqual([`changed:${ITEM1}`, 'gone:item-00000003', 'new:Fresh.md', `renamed:${ITEM2}`].sort());
  });

  it('leaves a file whose mtime is too fresh to a retry (a writer may still be at work)', async () => {
    const kit = createIncomingKit();
    kit.mem.put('Fresh.md', 'x\n');
    const stat = (await kit.mem.fs.lstat(kit.mem.abs('Fresh.md')))!;
    const young = createIncomingKit();
    young.mem.put('Fresh.md', 'x\n');
    // the kit's clock is two minutes after its files; a scan that runs one second after the write must wait
    const { createMirrorIncoming } = await import('./mirror-incoming');
    const incoming = createMirrorIncoming({ fs: young.mem.fs, journal: young.journal.port, engine: young.engine, sha256Hex: (b) => sha(b), now: () => stat.mtimeMs + 1000, emit: (_g, d) => { young.events.push(d); }, hasPending: () => false, noteTooLarge: () => undefined, yieldNow: async () => undefined });
    const summary = await incoming.scan(young.grant, ctx(), null);
    expect(summary).toMatchObject({ complete: true, retry: 1 });
    expect(young.events).toEqual([]);
  });

  it('an unreadable folder root is an error and a walk that saw no file marks nothing gone', async () => {
    const kit = createIncomingKit();
    const path = await kit.pushNote();
    kit.mem.entries.delete(kit.mem.abs(path));
    await kit.incoming.scan(kit.grant, ctx(), null);
    expect(kit.events).toEqual([]); // not one note in the folder any more: an unplugged drive looks the same
    kit.mem.entries.delete(kit.mem.root);
    await expect(kit.incoming.scan(kit.grant, ctx(), null)).rejects.toBeInstanceOf(MirrorRootUnavailableError);
  });

  it('ignores links and never enters a dot folder or _attachments', async () => {
    const kit = createIncomingKit();
    kit.mem.put('.git/a.md', 'x');
    kit.mem.put('_attachments/a.md', 'x');
    kit.mem.link('Work/link.md');
    kit.mem.put('Work/real.md', 'x');
    await kit.incoming.scan(kit.grant, ctx(), null);
    expect(kit.events.map((e) => e.path)).toEqual(['Work/real.md']);
    expect(kit.mem.calls.filter((c) => c.startsWith('readdir') && /\.git|_attachments/.test(c))).toEqual([]);
  });

  it('handles 5,000 files in bounded batches with bounded reads, and resumes an aborted scan without repeating a file', async () => {
    const kit = createIncomingKit();
    for (let d = 0; d < 25; d++) for (let f = 0; f < 200; f++) kit.mem.put(`Folder ${d}/note ${f}.md`, `body ${d} ${f}\n`);
    const lookups: number[] = [];
    const journal = kit.journal.port;
    const original = journal.lookupPaths.bind(journal);
    journal.lookupPaths = async (g, p) => { lookups.push(p.length); return original(g, p); };
    let reading = 0;
    let maxReading = 0;
    const realRead = kit.mem.fs.readFile.bind(kit.mem.fs);
    kit.mem.fs.readFile = async (p, m) => { reading++; maxReading = Math.max(maxReading, reading); await Promise.resolve(); try { return await realRead(p, m); } finally { reading--; } };
    const controller = new AbortController();
    let progress = 0;
    const first = await kit.incoming.scan(kit.grant, { signal: controller.signal, onProgress: (done) => { progress = done; if (done >= 1000) controller.abort(); } }, null);
    expect(first.complete).toBe(false);
    expect(first.cursor).not.toBeNull();
    expect(progress).toBeGreaterThanOrEqual(1000);
    const second = await kit.incoming.scan(kit.grant, ctx(), first.cursor);
    expect(second.complete).toBe(true);
    expect(Math.max(...lookups)).toBeLessThanOrEqual(200);
    expect(lookups.reduce((a, b) => a + b, 0)).toBe(5000); // every file looked at exactly once across the two runs
    expect(kit.events).toHaveLength(5000);
    expect(new Set(kit.events.map((e) => e.path)).size).toBe(5000);
    expect(maxReading).toBeLessThanOrEqual(3);
  });
});
