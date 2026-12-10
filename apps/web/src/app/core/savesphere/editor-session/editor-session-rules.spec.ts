import { describe, expect, it } from 'vitest';
import type { DesktopEditorSession } from '@dude-devtools/contracts/shared/models/platform-bridge.model';
import { EDITOR_ATTENTION_TEXT, EDITOR_SESSION_SOURCE, describeEditorSession, editorErrorText, editorSaveToIncomingEvent } from './editor-session-rules';

const session = (over: Partial<DesktopEditorSession> = {}): DesktopEditorSession => ({ itemId: 'item-00000001', state: 'editing', reason: null, startedAt: '2026-12-09T09:00:00Z', lastSyncedAt: null, saves: 0, conflicts: 0, ...over });
const opts = { stopping: false, stopRefused: false, now: Date.parse('2026-12-09T10:00:00Z') };

describe('editorSaveToIncomingEvent', () => {
  it('maps a save onto the mirror\'s changed event with its merge base and journal state written', () => {
    const e = editorSaveToIncomingEvent({ eventId: 'id', itemId: 'item-00000001', fileText: 'text', fileHash: 'h', baseBody: 'base', frontMatterRaw: 'savesphere_id: x' });
    expect(e).toEqual({
      eventId: 'id', grantId: EDITOR_SESSION_SOURCE, kind: 'changed', path: 'external-editor-copy.md', oldPath: null, itemId: 'item-00000001', journalState: 'written',
      fileText: 'text', fileHash: 'h', baseBody: 'base', frontMatterRaw: 'savesphere_id: x',
    });
  });
});

describe('describeEditorSession', () => {
  it('has nothing to say without a session', () => { expect(describeEditorSession(undefined, opts)).toBeNull(); });

  it('editing says so with a glyph and a word, and when the last save came back', () => {
    const none = describeEditorSession(session(), opts)!;
    expect(none).toMatchObject({ glyph: 'info', word: 'Editing', stopLabel: 'Stop editing', offerDiscard: false });
    expect(none.headline).toBe('Editing in your default app - changes sync back');
    expect(none.detail).toContain('No save has come back yet.');
    expect(describeEditorSession(session({ lastSyncedAt: '2026-12-09T09:58:00Z' }), opts)!.detail).toContain('Last save came back 2 min ago.');
    expect(describeEditorSession(session({ lastSyncedAt: '2026-12-09T09:59:50Z' }), opts)!.detail).toContain('just now');
    expect(describeEditorSession(session({ lastSyncedAt: '2026-12-08T09:00:00Z' }), opts)!.detail).toContain('1 d ago');
    expect(none.announce).toBe('Editing in your default app. Changes sync back.');
  });

  it('every attention reason has its own headline, a warning glyph and the word "Needs attention"', () => {
    const headlines = new Set<string>();
    for (const reason of Object.keys(EDITOR_ATTENTION_TEXT) as Array<keyof typeof EDITOR_ATTENTION_TEXT>) {
      const i = describeEditorSession(session({ state: 'needs-attention', reason }), opts)!;
      expect(i).toMatchObject({ glyph: 'warning', word: 'Needs attention', offerDiscard: true, stopLabel: 'Stop editing' });
      expect(i.announce).toBe(`Needs attention. ${i.headline}.`);
      headlines.add(i.headline);
    }
    expect(headlines.size).toBe(5);
  });

  it('a refused stop offers to discard, in words', () => {
    const i = describeEditorSession(session({ state: 'needs-attention', reason: 'conflict', conflicts: 1 }), { ...opts, stopRefused: true })!;
    expect(i.stopLabel).toBe('Stop and discard');
    expect(i.detail).toContain('discards the saved text that is not in the note');
  });

  it('stopping shows a busy glyph and the word Saving', () => {
    expect(describeEditorSession(session(), { ...opts, stopping: true })).toMatchObject({ glyph: 'busy', word: 'Saving' });
  });

  it('sentences never carry a path, a name or a code', () => {
    for (const { headline, detail } of Object.values(EDITOR_ATTENTION_TEXT)) expect(`${headline} ${detail}`).not.toMatch(/[A-Za-z]:\\|\/Users\/|\.tmp|\[[0-9a-f]{8}\]/);
  });
});

describe('editorErrorText', () => {
  it('maps closed codes and falls back to a generic sentence', () => {
    expect(editorErrorText('open-failed')).toContain('default app');
    expect(editorErrorText('limit')).toContain('Too many');
    expect(editorErrorText('something-new')).toBe(editorErrorText('unavailable'));
  });
});
