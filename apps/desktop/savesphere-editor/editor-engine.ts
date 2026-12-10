import { MirrorEchoGuard, composeMirrorFile, emitMirrorFrontMatter, mirrorContentHash } from '@dude-devtools/savesphere';
import type {
  DesktopEditorAttention, DesktopEditorSaveEvent, DesktopEditorSession, DesktopEditorStatus, DesktopMirrorIncomingResult, DesktopMirrorPushPayload,
} from '@dude-devtools/contracts/shared/models/platform-bridge.model';
import { DESKTOP_EDITOR_SESSIONS_MAX, DESKTOP_EDITOR_TEXT_MAX_BYTES } from '@dude-devtools/contracts/shared/models/platform-bridge.model';
import { editorConflictName, editorFileName } from './editor-paths';
import { EditorFsError } from './editor-ports';
import type { EditorFs, EditorOpener, EditorWatchHandle } from './editor-ports';

/**
 * The external-editor round-trip over ports (32-SS3, Milestone 921, PD-196). A session is one note's Markdown copy in a DUDE-DevTools-owned temporary folder, opened in the default application and watched; each save
 * comes back to the renderer as ONE queued event (`takeSaves`), which feeds it through the same incoming handler the mirror uses (`MirrorIncomingHandler`: same-block check, `mergeText3`, forward edit),
 * and answers (`resolveSave`). This module reads and writes only through `EditorFs` (a session id and a plain file name, never a path) and never merges: main has no Yjs.
 *
 *  - **Open**: the renderer sends the note's payload (the mirror's push payload, item id and content); the file name and the folder are derived here. One session per item, at most `DESKTOP_EDITOR_SESSIONS_MAX`.
 *  - **Saves**: the folder is watched (a save that writes a temp file and renames it over the copy is seen), a poll backs the watcher up, a changed file is read only after its size and mtime were the same at two
 *    checks one settle period apart, and a file whose bytes equal what was last handled (what main wrote, or the last save) is an echo and is dropped.
 *  - **Conflict**: a copy of the saved text is written beside the file as `<name> (conflict <device> <time>).md` (exclusively) and the session needs attention; the file and the note are never overwritten.
 *  - **End**: the item is closed, Stop editing, 24 hours without a save, or the app quits. The folder is removed through `EditorFs.removeSession` (only what main created). A stop, quit or idle end never
 *    drops a save that was not back in the note without saying so: Stop first sends the last save (and keeps the session when it cannot be applied); quit leaves such a folder for the stale sweep.
 *  - **Crash**: at the next start, folders with a marker older than 24 hours are removed; folders without a marker are never touched.
 */

export const EDITOR_SETTLE_MS = 1_000;
export const EDITOR_GONE_GRACE_MS = 6_000;
export const EDITOR_POLL_MS = 15_000;
export const EDITOR_IDLE_MS = 24 * 60 * 60 * 1000;
export const EDITOR_STALE_MS = 24 * 60 * 60 * 1000;
export const EDITOR_MAX_SETTLE_CHECKS = 300;
export const EDITOR_RETRY_LIMIT = 3;
export const EDITOR_TAKEN_TIMEOUT_MS = 120_000;
export const EDITOR_TAKE_BYTES_MAX = 8 * 1024 * 1024;

export type EditorErrorCode = 'bad-request' | 'unavailable' | 'not-found' | 'too-large' | 'limit' | 'open-failed' | 'trashed';
export class EditorSessionError extends Error {
  constructor(readonly code: EditorErrorCode) { super(code); this.name = 'EditorSessionError'; }
}

export interface EditorEngineDeps {
  readonly fs: EditorFs;
  readonly opener: EditorOpener;
  readonly sha256Hex: (bytes: Uint8Array) => string;
  readonly now: () => number;
  /** A fresh session id: 16 lower-case hex digits. */
  readonly newSessionId: () => string;
  readonly newEventId: () => string;
  /** A short, file-system-safe name of this device for a conflict copy. */
  readonly deviceLabel: string;
  /** The sessions' status changed. */
  readonly onChange: () => void;
  /** A save waits for `takeSaves`. */
  readonly onSavesReady: () => void;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
  readonly settleMs?: number;
  readonly graceMs?: number;
  readonly pollMs?: number;
  readonly idleMs?: number;
  readonly staleMs?: number;
  readonly maxSessions?: number;
}

interface Pending { id: string; text: string; hash: string; sig: string; state: 'queued' | 'taken'; takenAt: number; attempts: number; notBefore: number }

interface Session {
  readonly sid: string;
  readonly itemId: string;
  readonly fileName: string;
  readonly startedAt: number;
  readonly guard: MirrorEchoGuard;
  ready: boolean;
  dead: boolean;
  ending: boolean;
  state: 'editing' | 'needs-attention';
  reason: DesktopEditorAttention | null;
  baseBody: string;
  frontMatterRaw: string | null;
  lastSyncedAt: number | null;
  saves: number;
  conflicts: number;
  lastSig: string | null;
  sigSeen: string | null;
  checks: number;
  missingSince: number | null;
  checking: boolean;
  again: boolean;
  pending: Pending | null;
  watch: EditorWatchHandle | null;
  settleTimer: unknown;
  pollTimer: unknown;
  idleTimer: unknown;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export function createEditorEngine(deps: EditorEngineDeps) {
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number): unknown => { const t = setTimeout(fn, ms); t.unref?.(); return t; });
  const clearTimer = deps.clearTimer ?? ((h: unknown): void => clearTimeout(h as NodeJS.Timeout));
  const settleMs = deps.settleMs ?? EDITOR_SETTLE_MS;
  const graceMs = deps.graceMs ?? EDITOR_GONE_GRACE_MS;
  const pollMs = deps.pollMs ?? EDITOR_POLL_MS;
  const idleMs = deps.idleMs ?? EDITOR_IDLE_MS;
  const staleMs = deps.staleMs ?? EDITOR_STALE_MS;
  const maxSessions = deps.maxSessions ?? DESKTOP_EDITOR_SESSIONS_MAX;
  const sessions = new Map<string, Session>(); // by item id

  const snapshot = (s: Session): DesktopEditorSession => ({
    itemId: s.itemId, state: s.state, reason: s.reason, startedAt: new Date(s.startedAt).toISOString(),
    lastSyncedAt: s.lastSyncedAt === null ? null : new Date(s.lastSyncedAt).toISOString(), saves: s.saves, conflicts: s.conflicts,
  });
  const status = (): DesktopEditorStatus => ({ sessions: [...sessions.values()].filter((s) => s.ready && !s.dead).map(snapshot) });
  const clearAll = (s: Session): void => {
    for (const t of [s.settleTimer, s.pollTimer, s.idleTimer]) if (t !== null) clearTimer(t);
    s.settleTimer = null; s.pollTimer = null; s.idleTimer = null;
    s.watch?.close();
    s.watch = null;
  };
  const attention = (s: Session, reason: DesktopEditorAttention): void => { s.state = 'needs-attention'; s.reason = reason; deps.onChange(); };
  const healthy = (s: Session): void => { if (s.state !== 'editing' || s.reason !== null) { s.state = 'editing'; s.reason = null; deps.onChange(); } };

  const armIdle = (s: Session): void => {
    if (s.idleTimer !== null) clearTimer(s.idleTimer);
    s.idleTimer = setTimer(() => { s.idleTimer = null; void end(s); }, idleMs);
  };
  const armPoll = (s: Session): void => {
    if (s.pollTimer !== null) clearTimer(s.pollTimer);
    s.pollTimer = setTimer(() => { s.pollTimer = null; if (s.dead) return; schedule(s, 0); armPoll(s); }, pollMs);
  };
  function schedule(s: Session, ms: number): void {
    if (s.dead) return;
    if (s.settleTimer !== null) clearTimer(s.settleTimer);
    s.settleTimer = setTimer(() => { s.settleTimer = null; void check(s); }, ms);
  }

  /** Ends a session: stops everything it runs and removes its folder. Never throws. */
  async function end(s: Session): Promise<'removed' | 'residue' | 'missing' | 'refused'> {
    if (s.dead) return 'missing';
    s.dead = true;
    clearAll(s);
    if (sessions.get(s.itemId) === s) sessions.delete(s.itemId);
    deps.onChange();
    try { return await deps.fs.removeSession(s.sid); } catch { return 'residue'; }
  }

  // ---- reading a save --------------------------------------------------------------------------------------------------------------------

  type Read = { kind: 'ok'; text: string; hash: string } | { kind: 'too-large' } | { kind: 'not-text'; hash: string };
  async function readCopy(s: Session): Promise<Read> {
    const bytes = await deps.fs.read(s.sid, s.fileName, DESKTOP_EDITOR_TEXT_MAX_BYTES);
    if (bytes === null) return { kind: 'too-large' };
    const hash = deps.sha256Hex(bytes);
    try { return { kind: 'ok', text: decoder.decode(bytes), hash }; } catch { return { kind: 'not-text', hash }; }
  }

  /** Queues the save read from the file (or notes why it cannot be). `sig` is the size and mtime it was read at. */
  async function evaluate(s: Session, sig: string): Promise<void> {
    const read = await readCopy(s);
    s.lastSig = sig;
    if (read.kind === 'too-large') { attention(s, 'too-large'); return; }
    if (read.kind === 'not-text') { if (!s.guard.isEcho(s.fileName, read.hash)) { s.guard.recordWrite(s.fileName, read.hash); attention(s, 'not-text'); } return; }
    if (s.guard.isEcho(s.fileName, read.hash)) return; // what main wrote or the last save: nothing to bring back
    s.pending = { id: deps.newEventId(), text: read.text, hash: read.hash, sig, state: 'queued', takenAt: 0, attempts: 0, notBefore: 0 };
    armIdle(s);
    deps.onSavesReady();
  }

  async function check(s: Session): Promise<void> {
    if (s.dead || !s.ready) return;
    if (s.checking) { s.again = true; return; }
    s.checking = true;
    try {
      const stat = await deps.fs.stat(s.sid, s.fileName);
      if (stat === null || stat.kind !== 'file') {
        s.missingSince ??= deps.now();
        // an editor that saves by delete-and-rename shows the file gone for a moment: only a file still gone after the grace period is said aloud
        if (deps.now() - s.missingSince >= graceMs) { if (s.state === 'editing') attention(s, 'file-missing'); } else schedule(s, graceMs);
        return;
      }
      s.missingSince = null;
      if (s.reason === 'file-missing') healthy(s);
      const sig = `${stat.size}:${stat.mtimeMs}`;
      if (sig === s.lastSig) return;
      if (s.pending !== null && s.pending.state === 'taken') return; // resolveSave looks again
      const stable = s.sigSeen === sig && deps.now() - stat.mtimeMs >= settleMs;
      if (!stable) {
        s.sigSeen = sig;
        s.checks += 1;
        if (s.checks <= EDITOR_MAX_SETTLE_CHECKS) schedule(s, settleMs);
        return; // never settles: the poll looks again
      }
      s.checks = 0;
      await evaluate(s, sig);
    } catch {
      if (!s.dead) schedule(s, settleMs * 3);
    } finally {
      s.checking = false;
      if (s.again && !s.dead) { s.again = false; schedule(s, settleMs); }
    }
  }

  // ---- public ------------------------------------------------------------------------------------------------------------------------------

  async function open(payload: DesktopMirrorPushPayload): Promise<{ session: DesktopEditorSession; reopened: boolean }> {
    if (payload.trashed) throw new EditorSessionError('trashed');
    const existing = sessions.get(payload.itemId);
    if (existing !== undefined && existing.ready && !existing.dead) {
      // one session per item: the copy is opened again, never rewritten (it may hold a save that has not come back yet)
      const failed = await deps.opener(existing.sid, existing.fileName).catch(() => 'failed');
      if (failed !== '') throw new EditorSessionError('open-failed');
      armIdle(existing);
      return { session: snapshot(existing), reopened: true };
    }
    if (existing !== undefined) throw new EditorSessionError('unavailable'); // another open of the same item is still starting
    if (sessions.size >= maxSessions) throw new EditorSessionError('limit');

    const names = payload.collectionIds.map((id) => payload.notebooks.find((n) => n.id === id)?.name).filter((n): n is string => n !== undefined);
    const frontMatterRaw = emitMirrorFrontMatter({
      savesphereId: payload.itemId, type: payload.type, title: payload.title, tags: payload.tags, notebooks: names, created: payload.created, updated: payload.updated, url: payload.type === 'bookmark' ? payload.url ?? null : null,
    }, null);
    const text = composeMirrorFile(frontMatterRaw, payload.body);
    const bytes = encoder.encode(text);
    if (bytes.length > DESKTOP_EDITOR_TEXT_MAX_BYTES) throw new EditorSessionError('too-large');

    const sid = deps.newSessionId();
    const fileName = editorFileName(payload.title, payload.itemId);
    const guard = new MirrorEchoGuard();
    const s: Session = {
      sid, itemId: payload.itemId, fileName, startedAt: deps.now(), guard, ready: false, dead: false, ending: false, state: 'editing', reason: null, baseBody: payload.body, frontMatterRaw,
      lastSyncedAt: null, saves: 0, conflicts: 0, lastSig: null, sigSeen: null, checks: 0, missingSince: null, checking: false, again: false, pending: null, watch: null, settleTimer: null, pollTimer: null, idleTimer: null,
    };
    sessions.set(payload.itemId, s); // reserved before the first await, so two opens of one item cannot both start
    try {
      await deps.fs.createSession(sid, s.startedAt);
      await deps.fs.writeAtomic(sid, fileName, bytes);
      guard.recordWrite(fileName, mirrorContentHash(text, deps.sha256Hex));
      const stat = await deps.fs.stat(sid, fileName);
      s.lastSig = stat === null ? null : `${stat.size}:${stat.mtimeMs}`;
    } catch (error) {
      sessions.delete(payload.itemId);
      s.dead = true;
      await deps.fs.removeSession(sid).catch(() => undefined);
      void error;
      throw new EditorSessionError('unavailable');
    }
    const failed = await deps.opener(sid, fileName).catch(() => 'failed');
    if (failed !== '') {
      // the default application would not open it: a closed failure, and nothing is left behind
      sessions.delete(payload.itemId);
      s.dead = true;
      await deps.fs.removeSession(sid).catch(() => undefined);
      throw new EditorSessionError('open-failed');
    }
    s.ready = true;
    s.watch = deps.fs.watch(sid, (name) => { if (name === null || name === fileName) schedule(s, settleMs); }, () => { s.watch = null; });
    armPoll(s);
    armIdle(s);
    deps.onChange();
    return { session: snapshot(s), reopened: false };
  }

  /** The reasons that mean the user's saved text is held only by the copy (or its conflict copy): ending the session would lose it. */
  const LOSSY: ReadonlySet<DesktopEditorAttention> = new Set<DesktopEditorAttention>(['conflict', 'too-large', 'not-text', 'not-applied']);

  /** Whether ending the session would lose a save: one is waiting or with the renderer, one was not applied (its text lives in the copy), or the file holds bytes nobody judged. A missing copy holds nothing. */
  async function unsynced(s: Session): Promise<boolean> {
    if (s.pending !== null || (s.state === 'needs-attention' && s.reason !== null && LOSSY.has(s.reason))) return true;
    try {
      const stat = await deps.fs.stat(s.sid, s.fileName);
      if (stat === null || stat.kind !== 'file') return false;
      const read = await readCopy(s);
      return read.kind === 'too-large' ? true : !s.guard.isEcho(s.fileName, read.hash);
    } catch { return true; }
  }

  async function stop(itemId: string, options: { discard?: boolean } = {}): Promise<{ stopped: boolean; unsynced: boolean }> {
    const s = sessions.get(itemId);
    if (s === undefined || s.dead) return { stopped: true, unsynced: false };
    const holds = await unsynced(s);
    if (!holds) { await end(s); return { stopped: true, unsynced: false }; }
    if (options.discard === true) { await end(s); return { stopped: true, unsynced: true }; }
    // the last save goes back first; the session ends when the renderer answers `applied`, and stays (needing attention) otherwise
    if (s.pending === null && s.state === 'editing') {
      try {
        const stat = await deps.fs.stat(s.sid, s.fileName);
        if (stat !== null && stat.kind === 'file') await evaluate(s, `${stat.size}:${stat.mtimeMs}`);
      } catch { /* the poll looks again */ }
    }
    if (s.pending !== null) s.ending = true;
    else if (s.state === 'editing') attention(s, 'not-applied');
    return { stopped: false, unsynced: true };
  }

  function takeSaves(): { events: DesktopEditorSaveEvent[]; remaining: number } {
    const t = deps.now();
    const events: DesktopEditorSaveEvent[] = [];
    let bytes = 0;
    let remaining = 0;
    for (const s of sessions.values()) {
      const p = s.pending;
      if (s.dead || p === null) continue;
      if (p.state === 'taken' && t - p.takenAt > EDITOR_TAKEN_TIMEOUT_MS) { p.state = 'queued'; p.attempts += 1; }
      if (p.state !== 'queued' || p.notBefore > t) continue;
      if (p.attempts > EDITOR_RETRY_LIMIT) { s.pending = null; attention(s, 'not-applied'); continue; }
      const size = p.text.length * 2;
      if (events.length > 0 && bytes + size > EDITOR_TAKE_BYTES_MAX) { remaining += 1; continue; }
      p.state = 'taken';
      p.takenAt = t;
      bytes += size;
      events.push({ eventId: p.id, itemId: s.itemId, fileText: p.text, fileHash: p.hash, baseBody: s.baseBody, frontMatterRaw: s.frontMatterRaw });
    }
    return { events, remaining };
  }

  async function resolveSave(result: DesktopMirrorIncomingResult): Promise<void> {
    let owner: Session | undefined;
    for (const s of sessions.values()) if (s.pending !== null && s.pending.id === result.eventId) owner = s;
    const s = owner;
    const p = s?.pending;
    if (s === undefined || p === undefined || p === null || p.state !== 'taken' || s.dead) return; // unknown or already answered
    if (result.outcome === 'retry') {
      p.attempts += 1;
      if (p.attempts > EDITOR_RETRY_LIMIT) { s.pending = null; s.ending = false; attention(s, 'not-applied'); } else { p.state = 'queued'; p.notBefore = deps.now() + 30_000 * p.attempts; }
      return;
    }
    s.pending = null;
    s.guard.recordWrite(s.fileName, p.hash); // these bytes were judged: the same bytes again are an echo
    armIdle(s);
    if (result.outcome === 'applied') {
      s.baseBody = result.base;
      s.frontMatterRaw = result.frontMatterRaw;
      s.saves += 1;
      s.lastSyncedAt = deps.now();
      healthy(s);
      deps.onChange();
      if (s.ending) { await end(s); return; }
    } else if (result.outcome === 'conflict') {
      s.ending = false;
      s.conflicts += 1;
      await writeConflict(s, p.text);
      attention(s, 'conflict');
    } else if (result.outcome === 'refused' && result.reason === 'too-large') { s.ending = false; attention(s, 'too-large'); } else { s.ending = false; attention(s, 'not-applied'); }
    schedule(s, 0); // a save that came in while this one was with the renderer
  }

  /** `<name> (conflict <device> <time>).md` beside the copy, created exclusively; a name taken gets a counter. */
  async function writeConflict(s: Session, text: string): Promise<void> {
    const at = new Date(deps.now());
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      try { await deps.fs.writeNew(s.sid, editorConflictName(s.fileName, deps.deviceLabel, at, attempt), encoder.encode(text)); return; } catch (error) {
        if (!(error instanceof EditorFsError) || error.code !== 'exists') return;
      }
    }
  }

  /** The app is quitting: stops everything; a folder whose copy holds a save that is not in the note is left for the stale sweep, any other is removed. */
  async function shutdown(): Promise<{ removed: number; kept: number }> {
    let removed = 0;
    let kept = 0;
    for (const s of [...sessions.values()]) {
      if (s.dead) continue;
      const holds = s.ready ? await unsynced(s) : false;
      if (holds) { s.dead = true; clearAll(s); sessions.delete(s.itemId); kept += 1; continue; }
      const outcome = await end(s);
      if (outcome === 'removed') removed += 1; else kept += 1;
    }
    return { removed, kept };
  }

  /** At start: removes the folders a crash left (a marker, older than the stale age, not a live session). A folder without a marker is never touched. */
  async function sweepStale(): Promise<{ removed: number; skipped: number }> {
    let removed = 0;
    let skipped = 0;
    let found: Awaited<ReturnType<EditorFs['listSessions']>> = [];
    try { found = await deps.fs.listSessions(); } catch { return { removed, skipped }; }
    const live = new Set([...sessions.values()].map((s) => s.sid));
    for (const { sid, marker } of found) {
      if (marker === null || live.has(sid) || deps.now() - marker.createdAt < staleMs) { skipped += 1; continue; }
      if ((await deps.fs.removeSession(sid).catch(() => 'refused')) === 'removed') removed += 1; else skipped += 1;
    }
    return { removed, skipped };
  }

  return { open, stop, status, takeSaves, resolveSave, shutdown, sweepStale, count: (): number => sessions.size };
}

export type EditorEngine = ReturnType<typeof createEditorEngine>;
