import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createEditorEngine } from './editor-engine';
import { createNodeEditorFs, parseEditorMarker } from './editor-fs';
import { EDITOR_FS_VERBS, EDITOR_MARKER_NAME, EditorFsError } from './editor-ports';
import type { EditorWatchHandle } from './editor-ports';
import { payloadFor } from './editor-test-kit';

/** The real file system under a temporary folder standing in for `<temp>/DUDE/savesphere-editor-sessions`: create, modify, replace by rename, watch the folder, clean up, and refuse everything outside. */
let base: string;
let root: string;
let handle: EditorWatchHandle | null = null;
const SID = '0123456789abcdef';
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
beforeEach(() => { base = realpathSync(mkdtempSync(join(tmpdir(), 'dude-editor-fs-'))); root = join(base, 'DUDE-DevTools', 'savesphere-editor-sessions'); });
afterEach(() => { handle?.close(); handle = null; rmSync(base, { recursive: true, force: true }); });

async function until<T>(read: () => T | null | false, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== null && value !== false && value !== undefined) return value;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 30));
  }
}

describe('the node facade', () => {
  it('exposes exactly the listed verbs, and only removeSession deletes', () => {
    const fs = createNodeEditorFs(root);
    expect(Object.keys(fs).filter((k) => k !== 'absolute').sort()).toEqual([...EDITOR_FS_VERBS].sort());
    const source = readFileSync(join(import.meta.dirname, 'editor-fs.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect((source.match(/\b(unlink|rmdir|rm|rmSync)\(/g) ?? []).sort()).toEqual(['rmdir(', 'unlink(', 'unlink(']);
    for (const other of ['editor-engine.ts', 'editor-bridge.ts', 'editor-paths.ts', 'editor-validation.ts', 'editor-ports.ts']) {
      expect(readFileSync(join(import.meta.dirname, other), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''), other).not.toMatch(/\b(unlink|unlinkSync|rmdir|rmSync|rm|truncate|writeFile|copyFile|symlink)\s*\(/);
    }
  });

  it('creates the root and a session folder with a marker, writes and replaces the copy atomically, reads it back', async () => {
    const fs = createNodeEditorFs(root);
    await fs.createSession(SID, 1_700_000_000_000);
    expect(parseEditorMarker(readFileSync(join(root, SID, EDITOR_MARKER_NAME), 'utf8'))).toEqual({ v: 1, createdAt: 1_700_000_000_000, files: [] });
    await fs.writeAtomic(SID, 'Note [00000001].md', enc('v1'));
    await fs.writeAtomic(SID, 'Note [00000001].md', enc('v2 longer'));
    expect(readFileSync(join(root, SID, 'Note [00000001].md'), 'utf8')).toBe('v2 longer');
    expect(readdirSync(join(root, SID)).sort()).toEqual([EDITOR_MARKER_NAME, 'Note [00000001].md']); // no temp left behind
    expect(parseEditorMarker(readFileSync(join(root, SID, EDITOR_MARKER_NAME), 'utf8'))!.files).toEqual(['Note [00000001].md']);
    expect(await fs.stat(SID, 'Note [00000001].md')).toMatchObject({ kind: 'file', size: 9 });
    expect(await fs.stat(SID, 'missing.md')).toBeNull();
    expect(new TextDecoder().decode((await fs.read(SID, 'Note [00000001].md', 100))!)).toBe('v2 longer');
    expect(await fs.read(SID, 'Note [00000001].md', 3)).toBeNull();
    await expect(fs.createSession(SID, 1)).rejects.toMatchObject({ code: 'exists' });
    await fs.writeNew(SID, 'Note (conflict PC 2026-12-09 0900).md', enc('c'));
    await expect(fs.writeNew(SID, 'Note (conflict PC 2026-12-09 0900).md', enc('d'))).rejects.toMatchObject({ code: 'exists' });
    expect(readFileSync(join(root, SID, 'Note (conflict PC 2026-12-09 0900).md'), 'utf8')).toBe('c');
  });

  it('refuses hostile session ids and file names, and never touches anything outside the root', async () => {
    mkdirSync(join(base, 'outside'));
    writeFileSync(join(base, 'outside', 'precious.md'), 'precious');
    const fs = createNodeEditorFs(root);
    await fs.createSession(SID, 1);
    const sids = ['..', '../outside', '..\\outside', 'C:\\Windows', '/etc', SID + '/..', '', '0123456789ABCDEF', '0123456789abcde', '0123456789abcdef0', 'con', 'a'.repeat(300), '\u0000'];
    for (const sid of sids) {
      await expect(fs.createSession(sid, 1), sid).rejects.toMatchObject({ code: 'refused' });
      await expect(fs.writeAtomic(sid, 'a.md', enc('x')), sid).rejects.toMatchObject({ code: 'refused' });
      await expect(fs.stat(sid, 'a.md'), sid).rejects.toBeInstanceOf(EditorFsError);
      await expect(fs.read(sid, 'a.md', 10), sid).rejects.toBeInstanceOf(EditorFsError);
      expect(await fs.removeSession(sid), sid).toBe('refused');
      expect(fs.watch(sid, () => undefined, () => undefined), sid).toBeNull();
    }
    const names = ['../outside/precious.md', '..\\outside\\precious.md', '..', '.', 'a/b.md', 'C:\\x.md', 'C:x.md', '\\\\server\\share\\x', 'con.md', 'NUL', 'x.md ', 'x.md.', 'a\u0000b.md', '', 'a|b.md', 'a:b.md'];
    for (const name of names) {
      await expect(fs.writeAtomic(SID, name, enc('bad')), name).rejects.toMatchObject({ code: 'refused' });
      await expect(fs.writeNew(SID, name, enc('bad')), name).rejects.toMatchObject({ code: 'refused' });
      await expect(fs.stat(SID, name), name).rejects.toMatchObject({ code: 'refused' });
      await expect(fs.read(SID, name, 10), name).rejects.toMatchObject({ code: 'refused' });
    }
    // the facade's own files are never a caller's to name
    await expect(fs.writeAtomic(SID, EDITOR_MARKER_NAME, enc('{}'))).rejects.toMatchObject({ code: 'refused' });
    await expect(fs.writeNew(SID, '.dude-write.tmp', enc('x'))).rejects.toMatchObject({ code: 'refused' });
    expect(readFileSync(join(base, 'outside', 'precious.md'), 'utf8')).toBe('precious');
    expect(readdirSync(join(base, 'outside'))).toEqual(['precious.md']);
    expect(readdirSync(root)).toEqual([SID]);
    expect(() => fs.absolute(SID, '../x')).toThrow();
  });

  it('removes exactly what main made and the folder, and leaves what it did not', async () => {
    const fs = createNodeEditorFs(root);
    await fs.createSession(SID, 1);
    await fs.writeAtomic(SID, 'Note [00000001].md', enc('v1'));
    await fs.writeNew(SID, 'Note (conflict PC 2026-12-09 0900).md', enc('c'));
    expect(await fs.removeSession(SID)).toBe('removed');
    expect(existsSync(join(root, SID))).toBe(false);
    expect(existsSync(root)).toBe(true); // the root is never removed
    expect(await fs.removeSession(SID)).toBe('missing');

    await fs.createSession(SID, 1);
    await fs.writeAtomic(SID, 'Note [00000001].md', enc('v1'));
    writeFileSync(join(root, SID, 'editor-backup.md~'), 'the editor made this');
    mkdirSync(join(root, SID, 'sub'));
    writeFileSync(join(root, SID, 'sub', 'file.md'), 'inside a subfolder');
    expect(await fs.removeSession(SID)).toBe('residue');
    expect(readdirSync(join(root, SID)).sort()).toEqual([EDITOR_MARKER_NAME, 'editor-backup.md~', 'sub']); // main's copy is gone, everything else stays, the marker stays for the next sweep
    expect(readFileSync(join(root, SID, 'sub', 'file.md'), 'utf8')).toBe('inside a subfolder');
  });

  it('will not delete anything in a folder without a marker or with a planted marker', async () => {
    const fs = createNodeEditorFs(root);
    mkdirSync(root, { recursive: true });
    mkdirSync(join(root, SID));
    writeFileSync(join(root, SID, 'user.md'), 'the user\'s file');
    expect(await fs.removeSession(SID)).toBe('refused');
    expect(await fs.listSessions()).toEqual([{ sid: SID, marker: null }]);
    for (const planted of ['{"v":1,"createdAt":1,"files":["../../escape.md"]}', '{"v":1,"createdAt":1,"files":["user.md"],"extra":1}', '[]', 'not json', '{"v":2,"createdAt":1,"files":[]}', '{"v":1,"createdAt":-5,"files":[]}']) {
      writeFileSync(join(root, SID, EDITOR_MARKER_NAME), planted);
      expect(await fs.removeSession(SID), planted).toBe('refused');
    }
    expect(readFileSync(join(root, SID, 'user.md'), 'utf8')).toBe('the user\'s file');
    // a marker may list only plain names, so even a valid one can only reach inside its own folder
    expect(parseEditorMarker('{"v":1,"createdAt":1,"files":["a/b.md"]}')).toBeNull();
  });

  it('does not follow a link or junction where a session folder should be', async () => {
    mkdirSync(join(base, 'outside'));
    writeFileSync(join(base, 'outside', 'precious.md'), 'precious');
    writeFileSync(join(base, 'outside', EDITOR_MARKER_NAME), '{"v":1,"createdAt":1,"files":["precious.md"]}');
    mkdirSync(root, { recursive: true });
    try { symlinkSync(join(base, 'outside'), join(root, SID), 'junction'); } catch { return; } // no link support here: nothing to test
    const fs = createNodeEditorFs(root);
    expect(await fs.removeSession(SID)).toBe('refused');
    await expect(fs.writeAtomic(SID, 'a.md', enc('x'))).rejects.toMatchObject({ code: 'refused' });
    await expect(fs.read(SID, 'precious.md', 100)).rejects.toMatchObject({ code: 'refused' });
    expect(await fs.listSessions()).toEqual([]);
    expect(readFileSync(join(base, 'outside', 'precious.md'), 'utf8')).toBe('precious');
  });

  it('lists only session-named folders', async () => {
    const fs = createNodeEditorFs(root);
    await fs.createSession(SID, 5);
    mkdirSync(join(root, 'not-a-session'));
    writeFileSync(join(root, 'stray.txt'), 'x');
    expect(await fs.listSessions()).toEqual([{ sid: SID, marker: { v: 1, createdAt: 5, files: [] } }]);
    expect(await createNodeEditorFs(join(base, 'nothing-here')).listSessions()).toEqual([]);
  });
});

describe('the real watcher sees saves the way real editors make them', () => {
  it('reports a rename-over save (temp file, rename onto the copy) by watching the folder, not the inode', async () => {
    const fs = createNodeEditorFs(root);
    await fs.createSession(SID, 1);
    await fs.writeAtomic(SID, 'Note [00000001].md', enc('v1'));
    const seen: Array<string | null> = [];
    handle = fs.watch(SID, (n) => seen.push(n), () => undefined);
    expect(handle).not.toBeNull();
    const dir = join(root, SID);
    writeFileSync(join(dir, 'Note [00000001].md.tmp4321'), 'saved by rename');
    renameSync(join(dir, 'Note [00000001].md.tmp4321'), join(dir, 'Note [00000001].md'));
    await until(() => seen.includes('Note [00000001].md'));
    expect(readFileSync(join(dir, 'Note [00000001].md'), 'utf8')).toBe('saved by rename');
    // a second rename-over save is still seen (the first rename replaced the inode the watcher might have held)
    seen.length = 0;
    writeFileSync(join(dir, 'Note [00000001].md.tmp9999'), 'second');
    renameSync(join(dir, 'Note [00000001].md.tmp9999'), join(dir, 'Note [00000001].md'));
    await until(() => seen.includes('Note [00000001].md'));
  });

  it('the engine over the real folder: create, a rename-based save comes back, a modify comes back, cleanup removes the folder', async () => {
    const fs = createNodeEditorFs(root);
    const events: number[] = [];
    let n = 0;
    const engine = createEditorEngine({
      fs, opener: async () => '', sha256Hex: (b) => createHash('sha256').update(b).digest('hex'), now: () => Date.now(), newSessionId: () => SID, newEventId: () => `00000000-0000-4000-8000-${String(n++).padStart(12, '0')}`,
      deviceLabel: 'PC', onChange: () => undefined, onSavesReady: () => { events.push(1); }, settleMs: 120, pollMs: 60_000,
    });
    await engine.open(payloadFor('item-00000001'));
    const dir = join(root, SID);
    const name = readdirSync(dir).find((f) => f.endsWith('.md'))!;
    expect(name).toBe('Meeting notes [00000001].md');
    // an editor that saves by writing a temp file and renaming it over the copy
    writeFileSync(join(dir, `${name}.tmp1`), 'rename save\n');
    renameSync(join(dir, `${name}.tmp1`), join(dir, name));
    const first = await until(() => { const e = engine.takeSaves().events; return e.length > 0 ? e : null; });
    expect(first[0]!.fileText).toBe('rename save\n');
    await engine.resolveSave({ eventId: first[0]!.eventId, outcome: 'applied', itemId: 'item-00000001', base: 'b', frontMatterRaw: null });
    // an editor that saves in place
    writeFileSync(join(dir, name), 'in place save\n');
    const second = await until(() => { const e = engine.takeSaves().events; return e.length > 0 ? e : null; });
    expect(second[0]!.fileText).toBe('in place save\n');
    await engine.resolveSave({ eventId: second[0]!.eventId, outcome: 'applied', itemId: 'item-00000001', base: 'b2', frontMatterRaw: null });
    // another application's own stray file in the folder is none of the engine's business
    writeFileSync(join(dir, 'notes.md.swp'), 'swap');
    expect(await engine.stop('item-00000001')).toEqual({ stopped: true, unsynced: false });
    expect(existsSync(join(dir, name))).toBe(false); // main's copy is gone
    expect(existsSync(join(dir, 'notes.md.swp'))).toBe(true); // the foreign file is left
    expect(existsSync(join(dir, EDITOR_MARKER_NAME))).toBe(true);
  });
});
