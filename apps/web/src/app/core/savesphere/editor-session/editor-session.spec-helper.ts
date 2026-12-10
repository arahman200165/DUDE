import type {
  DesktopEditorBridge, DesktopEditorSaveEvent, DesktopEditorSession, DesktopEditorStatus, DesktopHubResult, DesktopMirrorIncomingResult, DesktopMirrorPushPayload,
} from '@dude-devtools/contracts/shared/models/platform-bridge.model';
import { vi } from 'vitest';

const ok = <T>(result: T): DesktopHubResult<T> => ({ ok: true, result });
const fail = (code: string): DesktopHubResult<never> => ({ ok: false, error: { code, message: 'main process text' } });

export const editorSession = (over: Partial<DesktopEditorSession> = {}): DesktopEditorSession => ({
  itemId: 'item-00000001', state: 'editing', reason: null, startedAt: '2026-12-09T09:00:00.000Z', lastSyncedAt: null, saves: 0, conflicts: 0, ...over,
});

export const editorPayload = (itemId = 'item-00000001', over: Partial<DesktopMirrorPushPayload> = {}): DesktopMirrorPushPayload => ({
  itemId, type: 'note', title: 'A note', trashed: false, body: 'Body.\n', tags: [], notebooks: [], collectionIds: [], created: '2026-12-01T00:00:00Z', updated: '2026-12-02T00:00:00Z', attachments: [], ...over,
});

/** A stateful in-memory `DesktopEditorBridge` for specs (32-SS3, Milestone 921): `open` adds a session (a second open of an item reopens it), `stop` follows `stopAnswer`, `emitStatus` and `emitSavesReady` push what main does. */
export function fakeEditorBridge(initial: readonly DesktopEditorSession[] = []) {
  const state = { sessions: [...initial], saves: [] as DesktopEditorSaveEvent[], stopAnswer: { stopped: true, unsynced: false }, openError: null as string | null, answers: [] as DesktopMirrorIncomingResult[] };
  const statusListeners = new Set<(status: DesktopEditorStatus) => void>();
  const readyListeners = new Set<() => void>();
  const snapshot = (): DesktopEditorStatus => ({ sessions: [...state.sessions] });
  const bridge = {
    state,
    open: vi.fn(async (payload: DesktopMirrorPushPayload): Promise<DesktopHubResult<{ session: DesktopEditorSession; reopened: boolean }>> => {
      if (state.openError !== null) return fail(state.openError);
      const existing = state.sessions.find((s) => s.itemId === payload.itemId);
      if (existing !== undefined) return ok({ session: existing, reopened: true });
      const session = editorSession({ itemId: payload.itemId });
      state.sessions.push(session);
      return ok({ session, reopened: false });
    }),
    stop: vi.fn(async (params: { itemId: string; discard?: boolean }): Promise<DesktopHubResult<{ stopped: boolean; unsynced: boolean }>> => {
      if (state.stopAnswer.stopped || params.discard === true) state.sessions = state.sessions.filter((s) => s.itemId !== params.itemId);
      return ok(params.discard === true ? { stopped: true, unsynced: true } : state.stopAnswer);
    }),
    status: vi.fn(async (): Promise<DesktopHubResult<DesktopEditorStatus>> => ok(snapshot())),
    takeSaves: vi.fn(async (): Promise<DesktopHubResult<{ events: DesktopEditorSaveEvent[]; remaining: number }>> => { const events = state.saves.splice(0); return ok({ events, remaining: 0 }); }),
    resolveSave: vi.fn(async (result: DesktopMirrorIncomingResult): Promise<DesktopHubResult<{ ok: true }>> => { state.answers.push(result); return ok({ ok: true as const }); }),
    onStatusChanged: vi.fn((callback: (status: DesktopEditorStatus) => void) => { statusListeners.add(callback); return () => { statusListeners.delete(callback); }; }),
    onSavesReady: vi.fn((callback: () => void) => { readyListeners.add(callback); return () => { readyListeners.delete(callback); }; }),
    emitStatus(sessions?: readonly DesktopEditorSession[]): void { if (sessions !== undefined) state.sessions = [...sessions]; for (const l of [...statusListeners]) l(snapshot()); },
    emitSavesReady(): void { for (const l of [...readyListeners]) l(); },
    get listenerCount(): number { return statusListeners.size + readyListeners.size; },
  };
  return bridge satisfies DesktopEditorBridge & Record<string, unknown>;
}
