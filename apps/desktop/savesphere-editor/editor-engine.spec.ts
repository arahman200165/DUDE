import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { splitMirrorFile } from '@dude-devtools/savesphere';
import type { DesktopMirrorIncomingResult } from '@dude-devtools/contracts/shared/models/platform-bridge.model';
import { EDITOR_IDLE_MS, EDITOR_POLL_MS, EDITOR_RETRY_LIMIT, EDITOR_SETTLE_MS, EDITOR_STALE_MS, EditorSessionError } from './editor-engine';
import { isEditorFileName } from './editor-paths';
import { ITEM1, ITEM2, createTestEngine, payloadFor } from './editor-test-kit';

const settle = async (): Promise<void> => { await vi.advanceTimersByTimeAsync(EDITOR_SETTLE_MS * 3); };
const applied = (eventId: string): DesktopMirrorIncomingResult => ({ eventId, outcome: 'applied', itemId: ITEM1, base: 'applied base', frontMatterRaw: 'savesphere_id: x' });
const FILE = 'Meeting notes [00000001].md';

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-09T09:00:00Z')); });
afterEach(() => { vi.useRealTimers(); });

async function opened(overrides = {}) {
  const t = createTestEngine(overrides);
  const { session, reopened } = await t.engine.open(payloadFor(ITEM1));
  return { ...t, session, reopened, sid: t.opened[0]!.sid };
}

describe('open', () => {
  it('writes the note as Markdown with its front matter into a session folder main names, opens it and watches the folder', async () => {
    const { mem, opened: o, sid, session, reopened } = await opened();
    expect(reopened).toBe(false);
    expect(o).toEqual([{ sid, name: FILE }]);
    expect(sid).toMatch(/^[0-9a-f]{16}$/);
    const parts = splitMirrorFile(mem.text(sid, FILE)!);
    expect(parts.frontMatterRaw).toContain('savesphere_id');
    expect(parts.frontMatterRaw).toContain('Projects');
    expect(parts.body).toBe('First paragraph.\n\nSecond paragraph.\n');
    expect(session).toMatchObject({ itemId: ITEM1, state: 'editing', reason: null, saves: 0, conflicts: 0, lastSyncedAt: null });
    expect(mem.calls.filter((c) => c.startsWith('watch'))).toEqual([`watch ${sid}`]);
    expect(mem.sessions.get(sid)!.marker!.files).toEqual([FILE]);
  });

  it('names the file from the sanitized title and the short id, whatever the title holds', async () => {
    const t = createTestEngine();
    await t.engine.open(payloadFor(ITEM1, { title: '..\\..\\Windows/System32: "x"?*|' }));
    const name = t.mem.names(t.opened[0]!.sid).find((n) => n.endsWith('.md'))!;
    expect(name).toMatch(/^[^\\/:*?"<>|]+ \[00000001\]\.md$/);
    expect(isEditorFileName(name)).toBe(true); // `..` inside a name is harmless: the separators are gone
  });

  it('refuses a trashed note, a copy over 2 MiB, and a tenth session', async () => {
    const t = createTestEngine();
    await expect(t.engine.open(payloadFor(ITEM1, { trashed: true }))).rejects.toMatchObject({ code: 'trashed' });
    await expect(t.engine.open(payloadFor(ITEM1, { body: 'x'.repeat(2 * 1024 * 1024 + 1) }))).rejects.toMatchObject({ code: 'too-large' });
    expect(t.mem.sessions.size).toBe(0);
    const small = createTestEngine({ maxSessions: 2 });
    await small.engine.open(payloadFor('item-00000001'));
    await small.engine.open(payloadFor('item-00000002'));
    await expect(small.engine.open(payloadFor('item-00000003'))).rejects.toMatchObject({ code: 'limit' });
  });

  it('allows exactly one session per item: a second open reopens the same copy and rewrites nothing', async () => {
    const t = createTestEngine();
    await t.engine.open(payloadFor(ITEM1));
    const sid = t.opened[0]!.sid;
    t.mem.editorSave(sid, FILE, 'edited and not yet back', false);
    const again = await t.engine.open(payloadFor(ITEM1, { body: 'different' }));
    expect(again.reopened).toBe(true);
    expect(t.opened).toHaveLength(2);
    expect(t.opened[1]).toEqual(t.opened[0]);
    expect(t.mem.text(sid, FILE)).toBe('edited and not yet back');
    expect(t.mem.sessions.size).toBe(1);
    expect(t.engine.status().sessions).toHaveLength(1);
  });

  it('two opens of one item at the same time start one session', async () => {
    const t = createTestEngine();
    const results = await Promise.allSettled([t.engine.open(payloadFor(ITEM1)), t.engine.open(payloadFor(ITEM1))]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(t.mem.sessions.size).toBe(1);
  });

  it('a default app that cannot open the copy is a closed failure and leaves nothing behind', async () => {
    const t = createTestEngine();
    t.state.openResult = 'No application is associated with the specified file.';
    await expect(t.engine.open(payloadFor(ITEM1))).rejects.toMatchObject({ code: 'open-failed' });
    expect(t.mem.sessions.size).toBe(0);
    expect(t.engine.status().sessions).toEqual([]);
    expect(t.engine.count()).toBe(0);
  });

  it('a folder that cannot be created or written is `unavailable` and leaves nothing behind', async () => {
    const t = createTestEngine();
    t.mem.hooks.failWrite = true;
    await expect(t.engine.open(payloadFor(ITEM1))).rejects.toBeInstanceOf(EditorSessionError);
    expect(t.mem.sessions.size).toBe(0);
    expect(t.opened).toEqual([]);
  });
});

describe('saves come back', () => {
  it('ignores the echo of main\'s own write and of unchanged bytes', async () => {
    const { engine, mem, sid } = await opened();
    mem.emit(sid, FILE);
    mem.editorSave(sid, FILE, mem.text(sid, FILE)!); // an editor re-saving the same bytes
    await settle();
    expect(engine.takeSaves().events).toEqual([]);
  });

  it('hands a settled save to the renderer once, with the merge base, and answers applied', async () => {
    const { engine, mem, sid, state } = await opened();
    mem.editorSave(sid, FILE, mem.text(sid, FILE)!.replace('First', 'Changed first'));
    await settle();
    expect(state.ready).toBe(1);
    const { events, remaining } = engine.takeSaves();
    expect(remaining).toBe(0);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ itemId: ITEM1, baseBody: 'First paragraph.\n\nSecond paragraph.\n' });
    expect(events[0]!.fileText).toContain('Changed first paragraph.');
    expect(events[0]!.fileHash).toMatch(/^[0-9a-f]{64}$/);
    expect(engine.takeSaves().events).toEqual([]); // taken once
    await engine.resolveSave(applied(events[0]!.eventId));
    expect(engine.status().sessions[0]).toMatchObject({ saves: 1, state: 'editing' });
    expect(engine.status().sessions[0]!.lastSyncedAt).not.toBeNull();
    // the same bytes again are an echo; the next real save carries the new base
    mem.emit(sid, FILE);
    await settle();
    expect(engine.takeSaves().events).toEqual([]);
    mem.editorSave(sid, FILE, 'Another version.\n');
    await settle();
    expect(engine.takeSaves().events[0]).toMatchObject({ baseBody: 'applied base', frontMatterRaw: 'savesphere_id: x' });
  });

  it('does not read a file that is still being written', async () => {
    const { engine, mem, sid } = await opened();
    mem.editorSave(sid, FILE, 'one');
    await vi.advanceTimersByTimeAsync(EDITOR_SETTLE_MS);
    mem.editorSave(sid, FILE, 'one two'); // still changing
    await vi.advanceTimersByTimeAsync(EDITOR_SETTLE_MS);
    expect(engine.takeSaves().events).toEqual([]);
    await settle();
    const events = engine.takeSaves().events;
    expect(events).toHaveLength(1);
    expect(events[0]!.fileText).toBe('one two');
  });

  it('sees a save that replaces the file by rename (temp file written, the copy briefly gone, the temp renamed over it)', async () => {
    const { engine, mem, sid } = await opened();
    mem.editorRenameSave(sid, FILE, 'Saved by rename.\n');
    await settle();
    const events = engine.takeSaves().events;
    expect(events).toHaveLength(1);
    expect(events[0]!.fileText).toBe('Saved by rename.\n');
    expect(engine.status().sessions[0]!.state).toBe('editing'); // the moment the file was gone is not an error
    // temp names the editor made are none of main's business
    expect(mem.calls.filter((c) => c.startsWith('read')).every((c) => c.endsWith(FILE))).toBe(true);
  });

  it('finds a save the watcher never reported (the poll), and sees a save that arrived while the renderer had the last one', async () => {
    const { engine, mem, sid } = await opened({ pollMs: 5_000 });
    mem.editorSave(sid, FILE, 'quiet save', false);
    await vi.advanceTimersByTimeAsync(5_000 + EDITOR_SETTLE_MS * 3);
    const first = engine.takeSaves().events;
    expect(first.map((e) => e.fileText)).toEqual(['quiet save']);
    mem.editorSave(sid, FILE, 'second save');
    await settle();
    expect(engine.takeSaves().events).toEqual([]); // the first is still with the renderer
    await engine.resolveSave(applied(first[0]!.eventId));
    await settle();
    expect(engine.takeSaves().events.map((e) => e.fileText)).toEqual(['second save']);
  });

  it('hands out a save the renderer did not answer again after two minutes, and gives up after the retry limit', async () => {
    const { engine, mem, sid, state } = await opened();
    mem.editorSave(sid, FILE, 'x');
    await settle();
    const first = engine.takeSaves().events[0]!;
    await engine.resolveSave({ eventId: first.eventId, outcome: 'retry' });
    expect(engine.takeSaves().events).toEqual([]); // not yet: a retry waits
    for (let i = 1; i <= EDITOR_RETRY_LIMIT; i += 1) {
      await vi.advanceTimersByTimeAsync(30_000 * i + 1);
      const again = engine.takeSaves().events;
      expect(again).toHaveLength(1);
      await engine.resolveSave({ eventId: again[0]!.eventId, outcome: 'retry' });
    }
    await vi.advanceTimersByTimeAsync(30_000 * 5);
    expect(engine.takeSaves().events).toEqual([]);
    expect(engine.status().sessions[0]).toMatchObject({ state: 'needs-attention', reason: 'not-applied' });
    expect(state.changes).toBeGreaterThan(0);
  });

  it('answers for an unknown or already answered event are no-ops', async () => {
    const { engine, mem, sid } = await opened();
    await engine.resolveSave(applied('00000000-0000-4000-8000-00000000ffff'));
    mem.editorSave(sid, FILE, 'x');
    await settle();
    const e = engine.takeSaves().events[0]!;
    await engine.resolveSave(applied(e.eventId));
    await engine.resolveSave(applied(e.eventId));
    expect(engine.status().sessions[0]!.saves).toBe(1);
  });
});

describe('conflicts and unreadable saves', () => {
  it('a conflict writes a conflict copy beside the file, needs attention, and overwrites nothing', async () => {
    const { engine, mem, sid } = await opened();
    mem.editorSave(sid, FILE, 'my conflicting save\n');
    await settle();
    const e = engine.takeSaves().events[0]!;
    await engine.resolveSave({ eventId: e.eventId, outcome: 'conflict', itemId: ITEM1 });
    const names = mem.names(sid);
    const conflict = names.find((n) => n.includes('(conflict'))!;
    expect(conflict).toMatch(/^Meeting notes \[00000001\] \(conflict TESTBOX \d{4}-\d{2}-\d{2} \d{4}\)\.md$/);
    expect(mem.text(sid, conflict)).toBe('my conflicting save\n');
    expect(mem.text(sid, FILE)).toBe('my conflicting save\n'); // the editor's file is untouched
    expect(mem.calls.filter((c) => c.startsWith('writeNew'))).toHaveLength(1);
    expect(engine.status().sessions[0]).toMatchObject({ state: 'needs-attention', reason: 'conflict', conflicts: 1 });
    // the same bytes are not judged again; a new save is, and a clean one clears the attention
    mem.emit(sid, FILE);
    await settle();
    expect(engine.takeSaves().events).toEqual([]);
    mem.editorSave(sid, FILE, 'resolved by hand\n');
    await settle();
    const next = engine.takeSaves().events[0]!;
    await engine.resolveSave(applied(next.eventId));
    expect(engine.status().sessions[0]).toMatchObject({ state: 'editing', reason: null });
  });

  it('two conflicts in one minute get two different copies', async () => {
    const { engine, mem, sid } = await opened();
    for (const text of ['one', 'two']) {
      mem.editorSave(sid, FILE, text);
      await settle();
      await engine.resolveSave({ eventId: engine.takeSaves().events[0]!.eventId, outcome: 'conflict', itemId: ITEM1 });
    }
    expect(mem.names(sid).filter((n) => n.includes('(conflict'))).toHaveLength(2);
  });

  it('a save over 2 MiB or that is not UTF-8 text is said, never sent', async () => {
    const { engine, mem, sid } = await opened();
    mem.editorSave(sid, FILE, new Uint8Array(2 * 1024 * 1024 + 1).fill(97));
    await settle();
    expect(engine.takeSaves().events).toEqual([]);
    expect(engine.status().sessions[0]).toMatchObject({ state: 'needs-attention', reason: 'too-large' });
    mem.editorSave(sid, FILE, new Uint8Array([0xff, 0xfe, 0xfd, 0x80]));
    await settle();
    expect(engine.takeSaves().events).toEqual([]);
    expect(engine.status().sessions[0]).toMatchObject({ reason: 'not-text' });
  });

  it('refusals and ignored answers need attention with a closed reason', async () => {
    const { engine, mem, sid } = await opened();
    mem.editorSave(sid, FILE, 'a');
    await settle();
    await engine.resolveSave({ eventId: engine.takeSaves().events[0]!.eventId, outcome: 'refused', reason: 'too-large' });
    expect(engine.status().sessions[0]!.reason).toBe('too-large');
    mem.editorSave(sid, FILE, 'b');
    await settle();
    await engine.resolveSave({ eventId: engine.takeSaves().events[0]!.eventId, outcome: 'ignored' });
    expect(engine.status().sessions[0]!.reason).toBe('not-applied');
  });

  it('a copy that stays gone is reported after the grace period, and clears when it returns', async () => {
    const { engine, mem, sid } = await opened({ graceMs: 4_000 });
    mem.remove(sid, FILE);
    await vi.advanceTimersByTimeAsync(EDITOR_SETTLE_MS + 5_000);
    expect(engine.status().sessions[0]).toMatchObject({ state: 'needs-attention', reason: 'file-missing' });
    mem.editorSave(sid, FILE, 'back\n');
    await settle();
    expect(engine.status().sessions[0]).toMatchObject({ state: 'editing', reason: null });
  });
});

describe('ending a session', () => {
  it('Stop editing removes the copy when nothing is waiting', async () => {
    const { engine, mem, sid } = await opened();
    expect(await engine.stop(ITEM1)).toEqual({ stopped: true, unsynced: false });
    expect(mem.sessions.has(sid)).toBe(false);
    expect(engine.status().sessions).toEqual([]);
    expect(await engine.stop(ITEM1)).toEqual({ stopped: true, unsynced: false }); // idempotent
  });

  it('Stop editing first sends the last save and ends only when it is applied', async () => {
    const { engine, mem, sid } = await opened();
    mem.editorSave(sid, FILE, 'last words', false); // not seen by the watcher yet
    expect(await engine.stop(ITEM1)).toEqual({ stopped: false, unsynced: true });
    expect(mem.sessions.has(sid)).toBe(true);
    const e = engine.takeSaves().events[0]!;
    expect(e.fileText).toBe('last words');
    await engine.resolveSave(applied(e.eventId));
    expect(mem.sessions.has(sid)).toBe(false);
    expect(engine.status().sessions).toEqual([]);
  });

  it('a last save that conflicts keeps the session and its copies; only an explicit discard removes them', async () => {
    const { engine, mem, sid } = await opened();
    mem.editorSave(sid, FILE, 'last words', false);
    await engine.stop(ITEM1);
    await engine.resolveSave({ eventId: engine.takeSaves().events[0]!.eventId, outcome: 'conflict', itemId: ITEM1 });
    expect(mem.sessions.has(sid)).toBe(true);
    expect(await engine.stop(ITEM1)).toEqual({ stopped: false, unsynced: true });
    expect(mem.sessions.has(sid)).toBe(true);
    expect(await engine.stop(ITEM1, { discard: true })).toEqual({ stopped: true, unsynced: true });
    expect(mem.sessions.has(sid)).toBe(false);
  });

  it('ends after 24 hours without a save, and a save restarts the clock', async () => {
    const { engine, mem, sid } = await opened({ pollMs: EDITOR_IDLE_MS * 2 });
    await vi.advanceTimersByTimeAsync(EDITOR_IDLE_MS - 60_000);
    mem.editorSave(sid, FILE, 'late save');
    await settle();
    const e = engine.takeSaves().events[0]!;
    await engine.resolveSave(applied(e.eventId));
    await vi.advanceTimersByTimeAsync(EDITOR_IDLE_MS - 60_000);
    expect(engine.status().sessions).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(engine.status().sessions).toEqual([]);
    expect(mem.sessions.has(sid)).toBe(false);
  });

  it('on quit removes the folders whose copy is in the note and leaves one holding a save that is not', async () => {
    const t = createTestEngine();
    await t.engine.open(payloadFor(ITEM1));
    await t.engine.open(payloadFor(ITEM2, { title: 'Other' }));
    const [sid1, sid2] = [t.opened[0]!.sid, t.opened[1]!.sid];
    t.mem.editorSave(sid2, 'Other [00000002].md', 'unsaved edit', false);
    expect(await t.engine.shutdown()).toEqual({ removed: 1, kept: 1 });
    expect(t.mem.sessions.has(sid1)).toBe(false);
    expect(t.mem.sessions.has(sid2)).toBe(true);
    expect(t.engine.status().sessions).toEqual([]);
    vi.setSystemTime(Date.now() + EDITOR_STALE_MS + 1_000);
    expect(await t.engine.sweepStale()).toEqual({ removed: 1, skipped: 0 });
    expect(t.mem.sessions.size).toBe(0);
  });

  it('a crash\'s leftovers are swept at the next start: only folders carrying the marker and older than a day', async () => {
    const t = createTestEngine();
    const now = Date.now();
    t.mem.plantMarked('aaaaaaaaaaaaaaaa', now - EDITOR_STALE_MS - 1_000);
    t.mem.plantMarked('bbbbbbbbbbbbbbbb', now - 60 * 60 * 1000);
    t.mem.plantUnmarked('cccccccccccccccc');
    expect(await t.engine.sweepStale()).toEqual({ removed: 1, skipped: 2 });
    expect([...t.mem.sessions.keys()].sort()).toEqual(['bbbbbbbbbbbbbbbb', 'cccccccccccccccc']);
    expect(t.mem.text('cccccccccccccccc', 'keep.md')).toBe('mine');
    expect(t.mem.calls.filter((c) => c.startsWith('removeSession'))).toEqual(['removeSession aaaaaaaaaaaaaaaa']);
  });

  it('a live session is never swept', async () => {
    const { engine, sid, mem } = await opened();
    vi.setSystemTime(Date.now() + EDITOR_STALE_MS * 2);
    expect(await engine.sweepStale()).toEqual({ removed: 0, skipped: 1 });
    expect(mem.sessions.has(sid)).toBe(true);
  });
});

describe('the poll interval is a backstop, not the main path', () => {
  it('a save is brought back by the watcher well before the poll', async () => {
    const { engine, mem, sid } = await opened();
    mem.editorSave(sid, FILE, 'fast');
    await settle();
    expect(EDITOR_POLL_MS).toBeGreaterThan(EDITOR_SETTLE_MS * 3);
    expect(engine.takeSaves().events).toHaveLength(1);
  });
});
