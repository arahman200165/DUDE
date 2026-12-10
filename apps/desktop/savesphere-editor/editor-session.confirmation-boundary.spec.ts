import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createNodeEditorFs } from './editor-fs';
import { EDITOR_MARKER_NAME } from './editor-ports';
import { parseOpenPayload, parseStopParams } from './editor-validation';
import { payloadFor } from './editor-test-kit';

/**
 * The Destructive-Action Contract for the external-editor round-trip (32-SS3, Milestone 921, PD-196). Opening a note in another app has NO standing authorization and no confirmation step because it
 * deletes nothing of the user's and writes only inside a DUDE-DevTools-owned temporary folder; the one delete (removing a finished session's copy) is bounded to what main created. This spec holds that line:
 * the renderer can name no path, the delete verb touches only files the marker lists inside a marked session folder under the root, and nothing a user or another application put there is removed.
 */
let base: string;
let root: string;
const SID = 'fedcba9876543210';
beforeEach(() => { base = realpathSync(mkdtempSync(join(tmpdir(), 'dude-editor-boundary-'))); root = join(base, 'sessions'); });
afterEach(() => { rmSync(base, { recursive: true, force: true }); });

describe('external editor: nothing of the user\'s is deleted or overwritten, and no path comes from the renderer', () => {
  it('the renderer can name an item and a title, never a folder or a file', () => {
    for (const key of ['path', 'filePath', 'fileName', 'folder', 'dir', 'sessionId', 'sid', 'root']) {
      expect(parseOpenPayload({ ...payloadFor('item-00000001'), [key]: 'C:\\Users\\x\\Documents' }), key).toBeNull();
      expect(parseStopParams({ itemId: 'item-00000001', [key]: 'C:\\Users\\x\\Documents' }), key).toBeNull();
    }
  });

  it('removing a session deletes only the files main created and leaves a user\'s or an editor\'s file, with the marker kept', async () => {
    const fs = createNodeEditorFs(root);
    await fs.createSession(SID, 1);
    await fs.writeAtomic(SID, 'Note [00000001].md', new TextEncoder().encode('copy'));
    writeFileSync(join(root, SID, 'my-own-file.md'), 'the user put this here');
    expect(await fs.removeSession(SID)).toBe('residue');
    expect(existsSync(join(root, SID, 'Note [00000001].md'))).toBe(false);
    expect(readFileSync(join(root, SID, 'my-own-file.md'), 'utf8')).toBe('the user put this here');
    expect(existsSync(join(root, SID, EDITOR_MARKER_NAME))).toBe(true);
  });

  it('a folder without main\'s marker, or with a marker that does not parse, is never touched', async () => {
    const fs = createNodeEditorFs(root);
    mkdirSync(join(root, SID), { recursive: true });
    writeFileSync(join(root, SID, 'notes.md'), 'the user\'s notes');
    expect(await fs.removeSession(SID)).toBe('refused');
    writeFileSync(join(root, SID, EDITOR_MARKER_NAME), '{"v":1,"createdAt":1,"files":["notes.md","../../x"]}');
    expect(await fs.removeSession(SID)).toBe('refused');
    expect(readFileSync(join(root, SID, 'notes.md'), 'utf8')).toBe('the user\'s notes');
  });

  it('a session id or file name that would leave the root is refused by every verb', async () => {
    const fs = createNodeEditorFs(root);
    writeFileSync(join(base, 'precious.md'), 'precious');
    await fs.createSession(SID, 1);
    expect(await fs.removeSession('..')).toBe('refused');
    expect(await fs.removeSession('../')).toBe('refused');
    await expect(fs.writeAtomic(SID, '../precious.md', new Uint8Array([1]))).rejects.toMatchObject({ code: 'refused' });
    await expect(fs.writeNew(SID, '..\\precious.md', new Uint8Array([1]))).rejects.toMatchObject({ code: 'refused' });
    expect(readFileSync(join(base, 'precious.md'), 'utf8')).toBe('precious');
  });
});
