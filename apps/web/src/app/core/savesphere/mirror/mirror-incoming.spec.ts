import { describe, expect, it, vi } from 'vitest';
import { mergeText3 } from '@dude-devtools/sync';
import { composeMirrorFile } from '@dude-devtools/savesphere';
import type { DesktopMirrorIncomingEvent, DesktopMirrorIncomingResult } from '@dude-devtools/contracts/shared/models/platform-bridge.model';
import { MirrorIncomingRunner } from './mirror-incoming';
import type { IncomingBridge, IncomingDocs, IncomingReplica } from './mirror-incoming';

const ID = 'item-00000001';
const ok = <T>(result: T) => ({ ok: true as const, result });
const NOW = '2026-12-09T10:00:00.000Z';

const itemRow = (over: Record<string, unknown> = {}) => ({ id: ID, type: 'note', title: 'Meeting', tags: ['work'], collectionIds: ['nb'], trashedAt: null, ...over });
const FM = `savesphere_id: ${ID}\ntype: note\ntitle: "Meeting"\ntags: [work]\nnotebooks: [Work]`;

const event = (over: Partial<DesktopMirrorIncomingEvent> = {}): DesktopMirrorIncomingEvent => ({
  eventId: 'e1', grantId: 'g1', kind: 'changed', path: 'Work/Meeting [00000001].md', oldPath: null, itemId: ID, journalState: 'written',
  fileText: composeMirrorFile(FM, 'Hello\n\nAdded\n'), fileHash: 'h', baseBody: 'Hello\n', frontMatterRaw: null, ...over,
} as DesktopMirrorIncomingEvent);

function setup(options: { item?: ReturnType<typeof itemRow> | null; docBody?: string; applyFails?: boolean; events?: DesktopMirrorIncomingEvent[]; replicaGone?: boolean } = {}) {
  const item = options.item === undefined ? itemRow() : options.item;
  const created: string[] = [];
  const replica = {
    getItem: vi.fn(async () => ok(item)),
    listCollections: vi.fn(async () => ok([{ id: 'nb', name: 'Work', parentId: null, kind: 'notebook', trashedAt: null, sort: 0, revision: 1, createdAt: NOW, updatedAt: NOW }])),
    listAttachments: vi.fn(async () => ok([])),
    editItem: vi.fn(async () => ok(itemRow())),
    createItem: vi.fn(async () => { created.push('new-1'); return ok(itemRow({ id: 'new-1' })); }),
    trashItem: vi.fn(async () => ok(itemRow({ trashedAt: NOW }))),
    restoreItem: vi.fn(async () => ok(itemRow())),
  };
  const docs: IncomingDocs = {
    readBody: vi.fn(async () => options.docBody ?? 'Hello\n'),
    applyBody: vi.fn(async () => { if (options.applyFails === true) throw new Error('append-failed'); }),
  };
  const queue = [...(options.events ?? [])];
  const resolved: DesktopMirrorIncomingResult[] = [];
  const bridge: IncomingBridge = {
    takeIncoming: vi.fn(async (params) => { const events = queue.splice(0, params?.limit ?? 10); return ok({ events, remaining: queue.length }); }),
    resolveIncoming: vi.fn(async (result) => { resolved.push(result); return ok({ ok: true as const }); }),
  };
  const runner = new MirrorIncomingRunner({ bridge, replica: () => (options.replicaGone === true ? undefined : (replica as unknown as IncomingReplica)), docs, mergeText: mergeText3, batch: 2 });
  return { runner, replica, docs, bridge, resolved, created };
}

describe('MirrorIncomingRunner.handle', () => {
  it('applies a file-only edit through the document and reports the new base', async () => {
    const { runner, docs, replica } = setup();
    const result = await runner.handle(event());
    expect(docs.applyBody).toHaveBeenCalledWith(ID, expect.stringContaining('Added'), { trustBlockIds: true });
    expect(replica.editItem).not.toHaveBeenCalled();
    expect(result).toMatchObject({ eventId: 'e1', outcome: 'applied', itemId: ID });
    expect(runner.stats.applied).toBe(1);
  });

  it('applies front matter changes as one metadata edit and restores a trashed item whose file came back', async () => {
    const { runner, replica } = setup({ item: itemRow({ trashedAt: NOW }) });
    const text = composeMirrorFile(FM.replace('title: "Meeting"', 'title: "New"'), 'Hello\n');
    const result = await runner.handle(event({ journalState: 'recycled', fileText: text }));
    expect(replica.restoreItem).toHaveBeenCalledWith({ itemId: ID });
    expect(replica.editItem).toHaveBeenCalledWith({ itemId: ID, patch: { title: 'New' } });
    expect(result.outcome).toBe('applied');
  });

  it('answers conflict and applies nothing when both sides changed the same block', async () => {
    const { runner, docs, replica } = setup({ docBody: 'Doc block\n' });
    const result = await runner.handle(event({ baseBody: 'Same\n', fileText: composeMirrorFile(FM, 'File block\n') }));
    expect(result).toEqual({ eventId: 'e1', outcome: 'conflict', itemId: ID });
    expect(docs.applyBody).not.toHaveBeenCalled();
    expect(replica.editItem).not.toHaveBeenCalled();
    expect(runner.stats.conflicts).toBe(1);
  });

  it('moves the item of a deleted file to the trash and never calls anything else', async () => {
    const { runner, replica, docs } = setup();
    const result = await runner.handle(event({ kind: 'gone', fileText: null, baseBody: null }));
    expect(replica.trashItem).toHaveBeenCalledWith({ itemId: ID });
    expect(docs.applyBody).not.toHaveBeenCalled();
    expect(result).toEqual({ eventId: 'e1', outcome: 'trashed', itemId: ID });
    const already = setup({ item: itemRow({ trashedAt: NOW }) });
    await already.runner.handle(event({ kind: 'gone', fileText: null, baseBody: null }));
    expect(already.replica.trashItem).not.toHaveBeenCalled();
  });

  it('creates a note for a new file, seeds its body, and reports the item and its base', async () => {
    const { runner, replica, docs } = setup({ item: null });
    const result = await runner.handle(event({ kind: 'new', itemId: null, journalState: null, path: 'Work/Idea.md', fileText: '# Idea\n\ntext\n', baseBody: null }));
    expect(replica.createItem).toHaveBeenCalledWith({ title: 'Idea', tags: [], collectionIds: ['nb'] });
    expect(docs.applyBody).toHaveBeenCalledWith('new-1', '# Idea\n\ntext\n', { trustBlockIds: false });
    expect(result).toMatchObject({ outcome: 'created', itemId: 'new-1', base: '# Idea\n\ntext\n' });
  });

  it('when seeding a new note fails it trashes that note and asks for a retry: an empty body is never journaled', async () => {
    const { runner, replica } = setup({ item: null, applyFails: true });
    const result = await runner.handle(event({ kind: 'new', itemId: null, journalState: null, path: 'Idea.md', fileText: 'text\n', baseBody: null }));
    expect(replica.trashItem).toHaveBeenCalledWith({ itemId: 'new-1' });
    expect(result).toEqual({ eventId: 'e1', outcome: 'retry' });
  });

  it('refuses an item that is not a note, ignores a missing one, retries when the replica is unavailable or a call throws', async () => {
    expect((await setup({ item: itemRow({ type: 'file' }) }).runner.handle(event())).outcome).toBe('refused');
    expect((await setup({ item: null }).runner.handle(event())).outcome).toBe('ignored');
    expect((await setup({ replicaGone: true }).runner.handle(event())).outcome).toBe('retry');
    const failing = setup({ applyFails: true });
    expect((await failing.runner.handle(event())).outcome).toBe('retry');
    expect(failing.runner.stats.retried).toBe(1);
  });
});

describe('MirrorIncomingRunner.pump', () => {
  it('takes in batches until main has none left, resolving each event once, in order', async () => {
    const events = [1, 2, 3, 4, 5].map((n) => event({ eventId: `e${n}`, kind: 'gone', fileText: null, baseBody: null }));
    const { runner, bridge, resolved } = setup({ events });
    await runner.pump();
    expect(resolved.map((r) => r.eventId)).toEqual(['e1', 'e2', 'e3', 'e4', 'e5']);
    expect(bridge.takeIncoming).toHaveBeenCalledTimes(4);
  });

  it('is single-flight: a ping during a pass joins it and one more pass picks up what arrived meanwhile', async () => {
    const { runner, bridge } = setup({ events: [event({ eventId: 'a', kind: 'gone', fileText: null, baseBody: null })] });
    const first = runner.pump();
    const second = runner.pump();
    expect(second).toBe(first);
    await first;
    expect(vi.mocked(bridge.takeIncoming).mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('survives a main process that does not answer and can be pumped again', async () => {
    const { runner, bridge } = setup();
    vi.mocked(bridge.takeIncoming).mockRejectedValueOnce(new Error('gone'));
    await expect(runner.pump()).resolves.toBeUndefined();
    await expect(runner.pump()).resolves.toBeUndefined();
    expect(bridge.takeIncoming).toHaveBeenCalledTimes(2);
  });

  it('does nothing once stopped', async () => {
    const { runner, bridge } = setup({ events: [event()] });
    runner.stop();
    await runner.pump();
    expect(bridge.takeIncoming).not.toHaveBeenCalled();
  });
});
