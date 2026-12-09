import { describe, expect, it, vi } from 'vitest';
import { EDITOR_MESSAGES, createEditorHandlers, editorEnvelope } from './editor-bridge';
import { EditorSessionError } from './editor-engine';
import { editorConflictName, editorFileName, isEditorFileName, isEditorSessionId } from './editor-paths';
import { parseOpenPayload, parseSaveResult, parseStopParams } from './editor-validation';
import { ITEM1, payloadFor } from './editor-test-kit';

describe('names', () => {
  it('a file name is one plain segment built from the title and the short id; a session id is main\'s own', () => {
    expect(editorFileName('Meeting notes', ITEM1)).toBe('Meeting notes [00000001].md');
    for (const title of ['', '   ', '...', 'CON', 'a/b\\c', 'x'.repeat(500), 'tab\tand\nnewline', '\u0000', '../../x']) {
      const name = editorFileName(title, ITEM1);
      expect(isEditorFileName(name), title).toBe(true);
      expect(name.length).toBeLessThan(90);
      expect(name).toMatch(/\[00000001\]\.md$/);
    }
    expect(isEditorFileName('a/b.md')).toBe(false);
    expect(isEditorFileName('..')).toBe(false);
    expect(isEditorSessionId('0123456789abcdef')).toBe(true);
    expect(isEditorSessionId('0123456789ABCDEF')).toBe(false);
    expect(isEditorSessionId('../0123456789a')).toBe(false);
    expect(editorConflictName('Note [0000abcd].md', 'PC', new Date('2026-12-09T09:05:00Z'))).toBe('Note [0000abcd] (conflict PC 2026-12-09 0905).md');
  });
});

describe('validation', () => {
  it('open takes exactly the mirror push payload; nothing in it can name a path', () => {
    expect(parseOpenPayload(payloadFor(ITEM1))).toMatchObject({ itemId: ITEM1 });
    expect(parseOpenPayload({ ...payloadFor(ITEM1), path: 'C:\\Windows\\x.md' })).toBeNull();
    expect(parseOpenPayload({ ...payloadFor(ITEM1), fileName: 'x.md' })).toBeNull();
    expect(parseOpenPayload({ ...payloadFor(ITEM1), itemId: '../../x' })).toBeNull();
    expect(parseOpenPayload({ ...payloadFor(ITEM1), itemId: 'C:\\x' })).toBeNull();
    expect(parseOpenPayload({ ...payloadFor(ITEM1), title: 'x'.repeat(1001) })).toBeNull();
    expect(parseOpenPayload(null)).toBeNull();
    expect(parseOpenPayload('x')).toBeNull();
    expect(parseOpenPayload([])).toBeNull();
    expect(parseOpenPayload(Object.assign(Object.create({ inherited: 1 }), payloadFor(ITEM1)))).toBeNull();
  });

  it('stop takes an item id and an optional boolean, nothing else', () => {
    expect(parseStopParams({ itemId: ITEM1 })).toEqual({ itemId: ITEM1, discard: false });
    expect(parseStopParams({ itemId: ITEM1, discard: true })).toEqual({ itemId: ITEM1, discard: true });
    for (const bad of [undefined, null, 'x', [], {}, { itemId: '../x' }, { itemId: ITEM1, discard: 'yes' }, { itemId: ITEM1, sid: '0123456789abcdef' }, { itemId: ITEM1, path: 'C:\\x' }, { itemId: 5 }]) expect(parseStopParams(bad), JSON.stringify(bad)).toBeNull();
  });

  it('a save result is the mirror\'s closed answer shape', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    expect(parseSaveResult({ eventId: id, outcome: 'applied', itemId: ITEM1, base: 'b', frontMatterRaw: null })).toMatchObject({ outcome: 'applied' });
    expect(parseSaveResult({ eventId: id, outcome: 'conflict', itemId: ITEM1 })).toEqual({ eventId: id, outcome: 'conflict', itemId: ITEM1 });
    expect(parseSaveResult({ eventId: id, outcome: 'retry' })).toEqual({ eventId: id, outcome: 'retry' });
    for (const bad of [{ eventId: '../x', outcome: 'retry' }, { eventId: id, outcome: 'delete' }, { eventId: id, outcome: 'applied', itemId: ITEM1, base: 5, frontMatterRaw: null }, { eventId: id, outcome: 'retry', path: 'x' }, null, 'x']) expect(parseSaveResult(bad), JSON.stringify(bad)).toBeNull();
  });
});

describe('handlers', () => {
  const engine = () => ({
    open: vi.fn(async () => ({ session: { itemId: ITEM1, state: 'editing' as const, reason: null, startedAt: 'now', lastSyncedAt: null, saves: 0, conflicts: 0 }, reopened: false })),
    stop: vi.fn(async () => ({ stopped: true, unsynced: false })),
    status: vi.fn(() => ({ sessions: [] })),
    takeSaves: vi.fn(() => ({ events: [], remaining: 0 })),
    resolveSave: vi.fn(async () => undefined),
  });
  const BAD = { ok: false, error: { code: 'bad-request', message: EDITOR_MESSAGES['bad-request'] } };

  it('runs nothing for a bad argument list, with the fixed sentence', async () => {
    const e = engine();
    const h = createEditorHandlers(e);
    expect(await h.open([])).toEqual(BAD);
    expect(await h.open([payloadFor(ITEM1), 'extra'])).toEqual(BAD);
    expect(await h.open([{ itemId: ITEM1 }])).toEqual(BAD);
    expect(await h.stop([{ itemId: ITEM1, path: 'C:\\x' }])).toEqual(BAD);
    expect(await h.status(['x'])).toEqual(BAD);
    expect(await h.takeSaves([{}])).toEqual(BAD);
    expect(await h.resolveSave([{ eventId: 'x' }])).toEqual(BAD);
    expect(e.open).not.toHaveBeenCalled();
    expect(e.stop).not.toHaveBeenCalled();
    expect(e.resolveSave).not.toHaveBeenCalled();
  });

  it('passes a valid request through and maps engine errors to closed codes and fixed sentences', async () => {
    const e = engine();
    const h = createEditorHandlers(e);
    expect(await h.open([payloadFor(ITEM1)])).toMatchObject({ ok: true, result: { reopened: false } });
    expect(await h.stop([{ itemId: ITEM1, discard: true }])).toEqual({ ok: true, result: { stopped: true, unsynced: false } });
    expect(e.stop).toHaveBeenCalledWith(ITEM1, { discard: true });
    e.open.mockRejectedValueOnce(new EditorSessionError('open-failed'));
    expect(await h.open([payloadFor(ITEM1)])).toEqual({ ok: false, error: { code: 'open-failed', message: EDITOR_MESSAGES['open-failed'] } });
    e.open.mockRejectedValueOnce(new Error('ENOENT C:\\Users\\someone\\secret.md'));
    const leak = await h.open([payloadFor(ITEM1)]);
    expect(leak).toEqual({ ok: false, error: { code: 'unavailable', message: EDITOR_MESSAGES.unavailable } });
    expect(JSON.stringify(leak)).not.toContain('secret');
  });

  it('every error sentence is fixed and carries no path or content', async () => {
    for (const message of Object.values(EDITOR_MESSAGES)) expect(message).not.toMatch(/[A-Za-z]:\\|\/Users\//);
    expect(await editorEnvelope(async () => { throw new EditorSessionError('limit'); })).toEqual({ ok: false, error: { code: 'limit', message: EDITOR_MESSAGES.limit } });
  });
});
