import { describe, expect, it } from 'vitest';
import { READ_ONLY_NOTES, editorAccess, fallbackNote } from './access';

const note = { type: 'note' as const, trashedAt: null, syncState: 'synced' as const };

describe('editorAccess', () => {
  it('lets a live note with a document be edited, and a brand new local note without one', () => {
    expect(editorAccess(note, { snapshot: null })).toEqual({ editable: true, reason: null });
    expect(editorAccess({ ...note, syncState: 'pending' }, null)).toEqual({ editable: true, reason: null });
    expect(editorAccess({ ...note, syncState: 'failed' }, null)).toEqual({ editable: true, reason: null });
  });

  it('is read-only for trash, a file, a missing item and a Hub note whose text has not been pulled', () => {
    expect(editorAccess({ ...note, trashedAt: '2026-12-06T10:00:00.000Z' }, { snapshot: null })).toEqual({ editable: false, reason: 'trashed' });
    expect(editorAccess({ ...note, type: 'file' }, null)).toEqual({ editable: false, reason: 'not-a-note' });
    expect(editorAccess(null, null)).toEqual({ editable: false, reason: 'not-on-device' });
    expect(editorAccess(note, null)).toEqual({ editable: false, reason: 'text-not-downloaded' });
  });
});

describe('fallbackNote', () => {
  it('names the specific reason, else the PD-155 notice', () => {
    expect(fallbackNote('text-not-downloaded', 'Editor unavailable.')).toBe(READ_ONLY_NOTES['text-not-downloaded']);
    expect(fallbackNote('render-process-gone', 'Editor unavailable.')).toBe('Editor unavailable.');
    expect(fallbackNote('constructor', 'Editor unavailable.')).toBe('Editor unavailable.');
    expect(fallbackNote(null, 'Editor unavailable.')).toBe('Editor unavailable.');
  });
});
