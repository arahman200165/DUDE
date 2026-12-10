import { describe, expect, it, vi } from 'vitest';
import type { DesktopMirrorIncomingEvent, DesktopMirrorIncomingResult } from '@dude-devtools/contracts/shared/models/platform-bridge.model';
import { MirrorIncomingHandler } from '../mirror/mirror-incoming';
import { EditorSessionRunner } from './editor-session-runner';
import { fakeEditorBridge } from './editor-session.spec-helper';

const save = (id: string, itemId = 'item-00000001') => ({ eventId: id, itemId, fileText: `text ${id}`, fileHash: 'h', baseBody: 'base', frontMatterRaw: null });

describe('EditorSessionRunner', () => {
  it('hands each save to the handler as a mirror `changed` event, one at a time, and answers with its result', async () => {
    const bridge = fakeEditorBridge();
    bridge.state.saves.push(save('00000000-0000-4000-8000-000000000001'), save('00000000-0000-4000-8000-000000000002', 'item-00000002'));
    const order: string[] = [];
    const handler = { handle: vi.fn(async (event: DesktopMirrorIncomingEvent): Promise<DesktopMirrorIncomingResult> => { order.push(`start ${event.itemId}`); await Promise.resolve(); order.push(`end ${event.itemId}`); return { eventId: event.eventId, outcome: 'conflict', itemId: event.itemId! }; }) };
    const runner = new EditorSessionRunner({ bridge, handler });
    await runner.pump();
    expect(order).toEqual(['start item-00000001', 'end item-00000001', 'start item-00000002', 'end item-00000002']);
    expect(handler.handle.mock.calls[0]![0]).toMatchObject({ kind: 'changed', journalState: 'written', itemId: 'item-00000001', fileText: 'text 00000000-0000-4000-8000-000000000001', baseBody: 'base' });
    expect(bridge.state.answers.map((a) => a.outcome)).toEqual(['conflict', 'conflict']);
    expect(runner.handled).toBe(2);
  });

  it('a pump while one runs joins it and runs once more, so a save that arrives meanwhile is not stranded', async () => {
    const bridge = fakeEditorBridge();
    bridge.state.saves.push(save('00000000-0000-4000-8000-000000000001'));
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const handler = { handle: vi.fn(async (event: DesktopMirrorIncomingEvent): Promise<DesktopMirrorIncomingResult> => { await gate; return { eventId: event.eventId, outcome: 'ignored' }; }) };
    const runner = new EditorSessionRunner({ bridge, handler });
    const first = runner.pump();
    await vi.waitFor(() => expect(handler.handle).toHaveBeenCalledTimes(1));
    bridge.state.saves.push(save('00000000-0000-4000-8000-000000000002'));
    const second = runner.pump();
    release();
    await Promise.all([first, second]);
    expect(handler.handle).toHaveBeenCalledTimes(2);
  });

  it('a stopped runner does nothing, and a main process that does not answer ends the pass quietly', async () => {
    const bridge = fakeEditorBridge();
    bridge.takeSaves.mockRejectedValueOnce(new Error('gone'));
    const handler = { handle: vi.fn() };
    const runner = new EditorSessionRunner({ bridge, handler });
    await expect(runner.pump()).resolves.toBeUndefined();
    runner.stop();
    bridge.state.saves.push(save('00000000-0000-4000-8000-000000000001'));
    await runner.pump();
    expect(handler.handle).not.toHaveBeenCalled();
  });

  it('is the mirror handler that judges the save: a save with no merge base and a different body is a conflict, never applied', async () => {
    const applyBody = vi.fn();
    const replica = {
      getItem: vi.fn(async () => ({ ok: true as const, result: { id: 'item-00000001', type: 'note', title: 'T', tags: [], collectionIds: [], trashedAt: null } })),
      listCollections: vi.fn(async () => ({ ok: true as const, result: [] })), listAttachments: vi.fn(async () => ({ ok: true as const, result: [] })),
      editItem: vi.fn(), createItem: vi.fn(), trashItem: vi.fn(), restoreItem: vi.fn(),
    };
    const handler = new MirrorIncomingHandler({ replica: () => replica as never, docs: { readBody: async () => 'doc body\n', applyBody }, mergeText: (_b, _o, t) => t });
    const bridge = fakeEditorBridge();
    bridge.state.saves.push({ ...save('00000000-0000-4000-8000-000000000001'), fileText: 'file body\n', baseBody: null as never });
    await new EditorSessionRunner({ bridge, handler }).pump();
    expect(bridge.state.answers).toEqual([{ eventId: '00000000-0000-4000-8000-000000000001', outcome: 'conflict', itemId: 'item-00000001' }]);
    expect(applyBody).not.toHaveBeenCalled();
  });
});

describe('the shared merge path (same-block check, mergeText3, forward edit)', () => {
  const ID = 'item-00000001';
  const FM = `---\nsavesphere_id: ${ID}\ntype: note\ntitle: "T"\n---\n\n`;
  async function run(doc: string, base: string, fileText: string) {
    const { mergeText3 } = await import('@dude-devtools/sync');
    const applyBody = vi.fn(async () => undefined);
    const replica = {
      getItem: vi.fn(async () => ({ ok: true as const, result: { id: ID, type: 'note', title: 'T', tags: [], collectionIds: [], trashedAt: null } })),
      listCollections: vi.fn(async () => ({ ok: true as const, result: [] })), listAttachments: vi.fn(async () => ({ ok: true as const, result: [] })),
      editItem: vi.fn(async () => ({ ok: true as const, result: {} })), createItem: vi.fn(), trashItem: vi.fn(), restoreItem: vi.fn(),
    };
    const handler = new MirrorIncomingHandler({ replica: () => replica as never, docs: { readBody: async () => doc, applyBody }, mergeText: mergeText3 });
    const bridge = fakeEditorBridge();
    bridge.state.saves.push({ eventId: '00000000-0000-4000-8000-000000000009', itemId: ID, fileText, fileHash: 'h', baseBody: base, frontMatterRaw: null });
    await new EditorSessionRunner({ bridge, handler }).pump();
    return { answer: bridge.state.answers[0]!, applyBody };
  }

  it('a save that changes one block applies as a forward edit and trusts block ids only because the copy carries our front matter', async () => {
    const base = 'First paragraph.\n\nSecond paragraph.\n';
    const { answer, applyBody } = await run(base, base, `${FM}First paragraph, edited.\n\nSecond paragraph.\n`);
    expect(answer).toMatchObject({ outcome: 'applied', base: 'First paragraph, edited.\n\nSecond paragraph.\n' });
    expect(applyBody).toHaveBeenCalledWith(ID, 'First paragraph, edited.\n\nSecond paragraph.\n', { trustBlockIds: true });
    const plain = await run(base, base, 'First paragraph, edited.\n\nSecond paragraph.\n');
    expect(plain.applyBody).toHaveBeenCalledWith(ID, 'First paragraph, edited.\n\nSecond paragraph.\n', { trustBlockIds: false });
  });

  it('edits to different blocks on the two sides merge into the note', async () => {
    const base = 'First paragraph.\n\nSecond paragraph.\n';
    const { answer, applyBody } = await run('First paragraph.\n\nSecond paragraph, edited here.\n', base, `${FM}First paragraph, edited there.\n\nSecond paragraph.\n`);
    expect(answer.outcome).toBe('applied');
    expect(applyBody).toHaveBeenCalledTimes(1);
    expect((applyBody.mock.calls[0] as unknown[])[1]).toBe('First paragraph, edited there.\n\nSecond paragraph, edited here.\n');
  });

  it('a block changed on both sides is a conflict and nothing is applied', async () => {
    const base = 'First paragraph.\n\nSecond paragraph.\n';
    const { answer, applyBody } = await run('Rewritten here entirely.\n\nSecond paragraph.\n', base, `${FM}Rewritten there entirely.\n\nSecond paragraph.\n`);
    expect(answer.outcome).toBe('conflict');
    expect(applyBody).not.toHaveBeenCalled();
  });
});
