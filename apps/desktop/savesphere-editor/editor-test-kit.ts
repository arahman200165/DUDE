import { createHash } from 'node:crypto';
import type { DesktopMirrorPushPayload } from '@dude-devtools/contracts/shared/models/platform-bridge.model';
import { EDITOR_MARKER_NAME, EDITOR_WRITE_TEMP_NAME, EditorFsError } from './editor-ports';
import type { EditorFs, EditorMarker, EditorStat } from './editor-ports';
import { createEditorEngine } from './editor-engine';
import type { EditorEngineDeps } from './editor-engine';

/** In-memory fakes for the external-editor specs (no `node:fs`, no Electron). Time is `Date.now()`, so `vi.useFakeTimers()` drives it. */
export const sha = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex');
export const ITEM1 = 'item-00000001';
export const ITEM2 = 'item-00000002';

interface FileEntry { bytes: Uint8Array; mtimeMs: number }
interface SessionEntry { marker: EditorMarker | null; files: Map<string, FileEntry>; watchers: Set<{ onName: (name: string | null) => void; onError: () => void }> }

export function createMemEditorFs() {
  const sessions = new Map<string, SessionEntry>();
  const calls: string[] = [];
  const hooks: { failCreate?: boolean; failWrite?: boolean; noWatch?: boolean } = {};
  const need = (sid: string): SessionEntry => { const s = sessions.get(sid); if (s === undefined) throw new EditorFsError('missing'); return s; };
  const encoder = new TextEncoder();
  const emit = (sid: string, name: string | null): void => { for (const w of sessions.get(sid)?.watchers ?? []) w.onName(name); };

  const fs: EditorFs = {
    async createSession(sid, createdAt) {
      calls.push(`createSession ${sid}`);
      if (hooks.failCreate === true) throw new EditorFsError('denied');
      if (sessions.has(sid)) throw new EditorFsError('exists');
      sessions.set(sid, { marker: { v: 1, createdAt, files: [] }, files: new Map(), watchers: new Set() });
    },
    async writeAtomic(sid, name, data) {
      calls.push(`writeAtomic ${sid} ${name}`);
      if (hooks.failWrite === true) throw new EditorFsError('denied');
      const s = need(sid);
      if (name === EDITOR_MARKER_NAME || name === EDITOR_WRITE_TEMP_NAME) throw new EditorFsError('refused');
      if (s.marker !== null && !s.marker.files.includes(name)) s.marker = { ...s.marker, files: [...s.marker.files, name] };
      s.files.set(name, { bytes: new Uint8Array(data), mtimeMs: Date.now() });
      emit(sid, name);
    },
    async writeNew(sid, name, data) {
      calls.push(`writeNew ${sid} ${name}`);
      const s = need(sid);
      if (s.files.has(name)) throw new EditorFsError('exists');
      if (s.marker !== null) s.marker = { ...s.marker, files: [...s.marker.files, name] };
      s.files.set(name, { bytes: new Uint8Array(data), mtimeMs: Date.now() });
    },
    async stat(sid, name): Promise<EditorStat | null> {
      calls.push(`stat ${sid} ${name}`);
      const f = need(sid).files.get(name);
      return f === undefined ? null : { kind: 'file', size: f.bytes.length, mtimeMs: f.mtimeMs };
    },
    async read(sid, name, max) {
      calls.push(`read ${sid} ${name}`);
      const f = need(sid).files.get(name);
      if (f === undefined) throw new EditorFsError('missing');
      return f.bytes.length > max ? null : new Uint8Array(f.bytes);
    },
    watch(sid, onName, onError) {
      calls.push(`watch ${sid}`);
      if (hooks.noWatch === true) return null;
      const entry = { onName, onError };
      need(sid).watchers.add(entry);
      return { close: (): void => { sessions.get(sid)?.watchers.delete(entry); } };
    },
    async listSessions() { return [...sessions].map(([sid, s]) => ({ sid, marker: s.marker })); },
    async removeSession(sid) {
      calls.push(`removeSession ${sid}`);
      const s = sessions.get(sid);
      if (s === undefined) return 'missing';
      if (s.marker === null) return 'refused';
      for (const name of s.marker.files) s.files.delete(name);
      if (s.files.size > 0) return 'residue';
      sessions.delete(sid);
      return 'removed';
    },
  };

  return {
    fs, calls, hooks, sessions,
    /** A folder with no marker (a user's own folder that happens to look like a session id). */
    plantUnmarked(sid: string): void { sessions.set(sid, { marker: null, files: new Map([['keep.md', { bytes: encoder.encode('mine'), mtimeMs: 1 }]]), watchers: new Set() }); },
    plantMarked(sid: string, createdAt: number, files: string[] = ['a.md']): void { sessions.set(sid, { marker: { v: 1, createdAt, files }, files: new Map(files.map((f) => [f, { bytes: encoder.encode('x'), mtimeMs: 1 }])), watchers: new Set() }); },
    /** The editor saves in place. */
    editorSave(sid: string, name: string, text: string | Uint8Array, notify = true): void {
      need(sid).files.set(name, { bytes: typeof text === 'string' ? encoder.encode(text) : text, mtimeMs: Date.now() });
      if (notify) emit(sid, name);
    },
    /** The editor saves the way VS Code, Obsidian and Notepad++ do: a temp file, then a rename over the copy (the target is briefly gone). */
    editorRenameSave(sid: string, name: string, text: string): void {
      const s = need(sid);
      s.files.set(`${name}.tmp1234`, { bytes: encoder.encode(text), mtimeMs: Date.now() });
      emit(sid, `${name}.tmp1234`);
      s.files.delete(name);
      emit(sid, name);
      const moved = s.files.get(`${name}.tmp1234`)!;
      s.files.delete(`${name}.tmp1234`);
      s.files.set(name, moved);
      emit(sid, name);
    },
    remove(sid: string, name: string): void { need(sid).files.delete(name); emit(sid, name); },
    text(sid: string, name: string): string | null { const f = sessions.get(sid)?.files.get(name); return f === undefined ? null : new TextDecoder().decode(f.bytes); },
    names(sid: string): string[] { return [...(sessions.get(sid)?.files.keys() ?? [])]; },
    emit,
  };
}

export const payloadFor = (itemId: string, overrides: Partial<DesktopMirrorPushPayload> = {}): DesktopMirrorPushPayload => ({
  itemId, type: 'note', title: 'Meeting notes', trashed: false, body: 'First paragraph.\n\nSecond paragraph.\n', tags: ['work'], notebooks: [{ id: 'nb-aaaaaaaa', name: 'Projects', parentId: null }], collectionIds: ['nb-aaaaaaaa'],
  created: '2026-12-01T10:00:00.000Z', updated: '2026-12-02T10:00:00.000Z', attachments: [], ...overrides,
});

export function createTestEngine(overrides: Partial<EditorEngineDeps> = {}) {
  const mem = createMemEditorFs();
  const opened: Array<{ sid: string; name: string }> = [];
  let counter = 0;
  const state = { openResult: '', changes: 0, ready: 0 };
  const engine = createEditorEngine({
    fs: mem.fs,
    opener: async (sid, name) => { opened.push({ sid, name }); return state.openResult; },
    sha256Hex: (bytes) => sha(bytes),
    now: () => Date.now(),
    newSessionId: () => { counter += 1; return counter.toString(16).padStart(16, '0'); },
    newEventId: () => `00000000-0000-4000-8000-${String(counter++).padStart(12, '0')}`,
    deviceLabel: 'TESTBOX',
    onChange: () => { state.changes += 1; },
    onSavesReady: () => { state.ready += 1; },
    ...overrides,
  });
  return { engine, mem, opened, state };
}
