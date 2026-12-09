import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CAPTURE_FS_VERBS, CaptureReadError, createNodeCaptureFs } from './capture-fs';

let root: string;
beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'dude-capfs-')); });
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

describe('the capture file system is read-only', () => {
  it('exposes read verbs only', () => {
    expect(Object.keys(createNodeCaptureFs()).sort()).toEqual([...CAPTURE_FS_VERBS].sort());
    expect([...CAPTURE_FS_VERBS]).toEqual(['readdir', 'lstat', 'readFile', 'hashFile']);
  });

  it('no capture module that touches sources contains a mutating file-system call or an Electron import', () => {
    const mutating = /\b(writeFile|writeFileSync|appendFile|rename|renameSync|unlink|unlinkSync|rm|rmSync|rmdir|truncate|copyFile|cp|mkdir|symlink|link|chmod|chown|utimes|createWriteStream|trashItem|moveItem|ftruncate)\s*\(/;
    for (const name of ['capture-fs.ts', 'capture-engine.ts', 'capture-service.ts', 'capture-settings.ts', 'agent-capture-port.ts']) {
      const source = readFileSync(join(__dirname, name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      expect(source, name).not.toMatch(mutating);
      expect(source, name).not.toMatch(/from 'electron'/);
    }
    const engine = readFileSync(join(__dirname, 'capture-engine.ts'), 'utf8');
    expect(engine).not.toMatch(/from 'node:fs/);
  });
});

describe('node capture fs', () => {
  it('lists kinds, reports missing as null, reads within a bound and hashes streaming', async () => {
    const fs = createNodeCaptureFs();
    mkdirSync(join(root, 'sub'));
    writeFileSync(join(root, 'a.md'), 'hello');
    writeFileSync(join(root, 'sub', 'b.bin'), Buffer.alloc(3000, 7));
    const entries = await fs.readdir(root);
    expect(entries.find((e) => e.name === 'a.md')?.kind).toBe('file');
    expect(entries.find((e) => e.name === 'sub')?.kind).toBe('dir');
    expect(await fs.lstat(join(root, 'nope'))).toBeNull();
    expect(await fs.lstat(join(root, 'a.md'))).toMatchObject({ size: 5, kind: 'file' });
    expect((await fs.readFile(join(root, 'a.md'), 100))?.toString()).toBe('hello');
    expect(await fs.readFile(join(root, 'sub', 'b.bin'), 100)).toBeNull();
    expect(await fs.hashFile(join(root, 'sub', 'b.bin'))).toEqual({ sha256: createHash('sha256').update(Buffer.alloc(3000, 7)).digest('hex'), size: 3000 });
    await expect(fs.hashFile(join(root, 'gone.bin'))).rejects.toMatchObject({ code: 'missing' });
    await expect(fs.readdir(join(root, 'gone'))).rejects.toBeInstanceOf(CaptureReadError);
  });

  it('reports a symbolic link as a link and does not read through it', async (ctx) => {
    const fs = createNodeCaptureFs();
    writeFileSync(join(root, 'target.txt'), 'secret');
    try { symlinkSync(join(root, 'target.txt'), join(root, 'ln.txt')); } catch { ctx.skip(); return; }
    expect((await fs.readdir(root)).find((e) => e.name === 'ln.txt')?.kind).toBe('link');
    expect((await fs.lstat(join(root, 'ln.txt')))?.kind).toBe('link');
  });
});
