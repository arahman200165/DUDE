import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGrantStore } from './quick-capture-grants';

describe('quick-capture file grants', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qc-grants-'));
  const file = join(dir, 'note.txt');
  const folder = join(dir, 'folder');
  writeFileSync(file, 'hello');
  mkdirSync(folder);
  afterAll(() => { rmSync(file, { force: true }); rmSync(folder, { force: true, recursive: true }); rmSync(dir, { force: true, recursive: true }); });

  it('grants a regular file as an opaque id that carries the name and size but never the path', async () => {
    const store = createGrantStore();
    const grant = await store.add(file);
    expect(grant).toMatchObject({ name: 'note.txt', size: 5 });
    expect(JSON.stringify(grant)).not.toContain(dir.replace(/\\/g, '\\\\'));
    expect(grant!.grantId).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect(store.resolve([grant!.grantId])).toEqual([file]);
  });

  it('refuses folders, missing paths and a full store', async () => {
    const store = createGrantStore({ max: 1 });
    expect(await store.add(folder)).toBeNull();
    expect(await store.add(join(dir, 'missing.txt'))).toBeNull();
    expect(await store.add(file)).not.toBeNull();
    expect(await store.add(file)).toBeNull();
  });

  it('refuses the whole submit when any id is unknown, guessed, repeated, expired, consumed or released', async () => {
    let now = 1_000;
    const store = createGrantStore({ now: () => now, ttlMs: 100 });
    const a = (await store.add(file))!;
    const b = (await store.add(file))!;
    expect(store.resolve([a.grantId, b.grantId])).toEqual([file, file]);
    expect(store.resolve([a.grantId, 'AAAAAAAAAAAAAAAAAAAAAAAA'])).toBeNull();
    expect(store.resolve([a.grantId, a.grantId])).toBeNull();
    store.consume([a.grantId]);
    expect(store.resolve([a.grantId])).toBeNull();
    expect(store.release(b.grantId)).toBe(true);
    expect(store.resolve([b.grantId])).toBeNull();
    const c = (await store.add(file))!;
    now += 101;
    expect(store.resolve([c.grantId])).toBeNull();
    expect(store.size).toBe(0);
  });

  it('forgets everything on clear', async () => {
    const store = createGrantStore();
    const g = (await store.add(file))!;
    store.clear();
    expect(store.resolve([g.grantId])).toBeNull();
  });
});
