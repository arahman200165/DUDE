import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MIRROR_CONSEQUENCE_CLASS, MIRROR_TOKEN_TTL_MS } from './mirror-service';
import { MIRROR_TEST_ROOT, createServiceKit, payload } from './mirror-test-kit';

/**
 * Destructive-Action Contract boundary for "Mirror to a Markdown folder" (32-SS3, Milestone 919 part B, ConsequenceClass filesystem-write): a preview counts and writes nothing; only a confirmed,
 * single-use, 60 second, window-bound token that still matches the preview creates the standing grant; no file is written, moved or sent to the Recycle Bin without a grant; revoking removes
 * authority in one step and deletes nothing.
 */
const WINDOW = 7;
const OTHER_WINDOW = 8;
const ALL = { all: true } as const;

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-12-09T10:00:00Z')); });
afterEach(() => { vi.useRealTimers(); });

const mutating = (kit: ReturnType<typeof createServiceKit>): string[] => kit.mem.calls.filter((c) => /^(writeTemp|writeNew|rename|mkdirp)/.test(c));

describe('Mirror to a Markdown folder confirmation boundary', () => {
  it('is a filesystem-write action', async () => {
    expect(MIRROR_CONSEQUENCE_CLASS).toBe('filesystem-write');
    expect((await createServiceKit().service.preview(WINDOW, { rootPath: MIRROR_TEST_ROOT, scope: ALL })).consequence).toBe('filesystem-write');
  });

  it('a preview creates no grant and writes nothing, however often it runs', async () => {
    const kit = createServiceKit();
    await kit.service.preview(WINDOW, { rootPath: MIRROR_TEST_ROOT, scope: ALL });
    await kit.service.preview(WINDOW, { rootPath: MIRROR_TEST_ROOT, scope: ALL });
    expect(kit.stored.grants).toEqual([]);
    expect(kit.stored.saves).toBe(0);
    expect(mutating(kit)).toEqual([]);
    expect(kit.journal.rows.size).toBe(0);
  });

  it.each([undefined, null, '', 'guessed-token', 42, {}])('refuses confirm without a real token (%s)', async (bad) => {
    const kit = createServiceKit();
    await kit.service.preview(WINDOW, { rootPath: MIRROR_TEST_ROOT, scope: ALL });
    await expect(kit.service.confirm(WINDOW, bad)).rejects.toMatchObject({ code: 'confirmation-required' });
    expect(kit.stored.grants).toEqual([]);
  });

  it('a token is single use', async () => {
    const kit = createServiceKit();
    const { token } = await kit.service.preview(WINDOW, { rootPath: MIRROR_TEST_ROOT, scope: ALL });
    await kit.service.confirm(WINDOW, token);
    await expect(kit.service.confirm(WINDOW, token)).rejects.toMatchObject({ code: 'confirmation-required' });
    expect(kit.stored.grants).toHaveLength(1);
  });

  it('a token expires after 60 seconds', async () => {
    const kit = createServiceKit();
    const { token } = await kit.service.preview(WINDOW, { rootPath: MIRROR_TEST_ROOT, scope: ALL });
    vi.setSystemTime(Date.now() + MIRROR_TOKEN_TTL_MS + 1);
    await expect(kit.service.confirm(WINDOW, token)).rejects.toMatchObject({ code: 'confirmation-required' });
    expect(kit.stored.grants).toEqual([]);
  });

  it('a token is bound to the window that asked', async () => {
    const kit = createServiceKit();
    const { token } = await kit.service.preview(WINDOW, { rootPath: MIRROR_TEST_ROOT, scope: ALL });
    await expect(kit.service.confirm(OTHER_WINDOW, token)).rejects.toMatchObject({ code: 'confirmation-required' });
    expect(kit.stored.grants).toEqual([]);
  });

  it('a newer preview replaces the older token', async () => {
    const kit = createServiceKit();
    const first = await kit.service.preview(WINDOW, { rootPath: MIRROR_TEST_ROOT, scope: ALL });
    const second = await kit.service.preview(WINDOW, { rootPath: MIRROR_TEST_ROOT, scope: { notebookIds: ['nb-aaaaaaaa'] } });
    await expect(kit.service.confirm(WINDOW, first.token)).rejects.toMatchObject({ code: 'confirmation-required' });
    await kit.service.confirm(WINDOW, second.token);
    expect(kit.stored.grants[0]!.scope).toEqual({ notebookIds: ['nb-aaaaaaaa'] });
  });

  it('confirm re-checks the folder: one that became a link or disappeared gets no grant', async () => {
    const kit = createServiceKit();
    const { token } = await kit.service.preview(WINDOW, { rootPath: MIRROR_TEST_ROOT, scope: ALL });
    kit.mem.entries.set(kit.mem.root, { kind: 'link', bytes: new Uint8Array(), mtimeMs: 1 });
    await expect(kit.service.confirm(WINDOW, token)).rejects.toMatchObject({ code: 'folder-unusable' });
    expect(kit.stored.grants).toEqual([]);
  });

  it('nothing is written, moved or recycled while no grant exists', async () => {
    const kit = createServiceKit();
    await kit.service.push(payload());
    await kit.service.push(payload({ trashed: true }));
    expect(mutating(kit)).toEqual([]);
    expect(kit.trash.trashed).toEqual([]);
  });

  it('a confirmed grant writes only on push, and revoking deletes and recycles nothing', async () => {
    const kit = createServiceKit();
    const { token } = await kit.service.preview(WINDOW, { rootPath: MIRROR_TEST_ROOT, scope: ALL });
    await kit.service.confirm(WINDOW, token);
    expect(mutating(kit)).toEqual([]);
    await kit.service.push(payload());
    const files = kit.mem.files();
    await kit.service.revoke(kit.stored.grants[0]!.id);
    expect(kit.mem.files()).toEqual(files);
    expect(kit.trash.trashed).toEqual([]);
    expect(kit.mem.calls.some((c) => /unlink|remove|delete/i.test(c))).toBe(false);
  });
});
