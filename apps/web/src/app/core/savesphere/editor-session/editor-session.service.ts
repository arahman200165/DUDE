import { DestroyRef, Injectable, InjectionToken, computed, inject, signal } from '@angular/core';
import { mergeText3 } from '@dude-devtools/sync';
import type { DesktopEditorBridge, DesktopEditorSession, DesktopEditorStatus, DesktopMirrorPushPayload } from '@dude-devtools/contracts/shared/models/platform-bridge.model';
import { PLATFORM_BRIDGE } from '../../platform/platform-bridge.adapter';
import { MirrorIncomingHandler } from '../mirror/mirror-incoming';
import { replicaIncomingDocs } from '../mirror/mirror-incoming-docs';
import { MirrorPayloadBuilder, replicaDocToBody } from '../mirror/mirror-payload-builder';
import { EditorSessionRunner } from './editor-session-runner';
import type { EditorSaveHandler } from './editor-session-runner';

/** How an item becomes the payload a session opens from (a seam for specs; the default reads the replica and loads Yjs on first use, in its own chunk). */
export const EDITOR_PAYLOAD_SOURCE = new InjectionToken<() => { build(itemId: string): Promise<DesktopMirrorPushPayload | null> }>('DUDE-DevTools editor payload source', {
  providedIn: 'root',
  factory: () => {
    const platform = inject(PLATFORM_BRIDGE);
    return () => new MirrorPayloadBuilder({ replica: () => platform.get()?.savesphere, docToBody: replicaDocToBody(() => platform.get()?.savesphere) });
  },
});

/** The handler that applies a save to the note (a seam for specs): the mirror's own `MirrorIncomingHandler` over the desktop replica. */
export const EDITOR_SAVE_HANDLER = new InjectionToken<() => EditorSaveHandler>('DUDE-DevTools editor save handler', {
  providedIn: 'root',
  factory: () => {
    const platform = inject(PLATFORM_BRIDGE);
    return () => new MirrorIncomingHandler({ replica: () => platform.get()?.savesphere, docs: replicaIncomingDocs(() => platform.get()?.savesphere), mergeText: mergeText3 });
  },
});

/** How often the runner asks main for waiting saves besides its own ping (a lost ping must never strand a save). */
export const EDITOR_SAVES_POLL_MS = 30_000;

export type EditorOpenResult = { readonly ok: true; readonly reopened: boolean } | { readonly ok: false; readonly code: string };
export type EditorStopState = 'stopping' | 'refused';

/**
 * The renderer side of the external-editor round-trip (32-SS3, Milestone 921, PD-196). LAZY: loaded only by the dynamic imports in `editor-session.lazy.ts` and `savesphere-external-editor.ts`, and only
 * where `window.dude.savesphereEditor` exists. It keeps the sessions main reports as a signal, opens a session from an item id (the payload is built here, the path is main's), stops one, and runs the
 * save runner that brings each save back through the mirror's merge. It never holds or sends a path.
 */
@Injectable({ providedIn: 'root' })
export class ExternalEditorService {
  private readonly platform = inject(PLATFORM_BRIDGE);
  private readonly makeSource = inject(EDITOR_PAYLOAD_SOURCE);
  private readonly makeHandler = inject(EDITOR_SAVE_HANDLER);
  private runner: EditorSessionRunner | null = null;
  private unsubscribers: Array<() => void> = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private started = false;

  readonly sessions = signal<readonly DesktopEditorSession[]>([]);
  private readonly stopStates = signal<ReadonlyMap<string, EditorStopState>>(new Map());
  readonly available = computed(() => this.bridge() !== undefined);

  constructor() { inject(DestroyRef).onDestroy(() => this.shutdown()); }

  private bridge(): DesktopEditorBridge | undefined { return this.platform.get()?.savesphereEditor; }

  sessionFor(itemId: string): DesktopEditorSession | undefined { return this.sessions().find((s) => s.itemId === itemId); }
  stopStateFor(itemId: string): EditorStopState | undefined { return this.stopStates().get(itemId); }

  /** Subscribes to the sessions and the saves main has waiting, and reads both once. Idempotent; nothing where the bridge is absent. */
  async start(): Promise<void> {
    const bridge = this.bridge();
    if (this.started || bridge === undefined) return;
    this.started = true;
    const runner = new EditorSessionRunner({ bridge, handler: this.makeHandler() });
    this.runner = runner;
    this.unsubscribers = [bridge.onStatusChanged((status) => this.apply(status)), bridge.onSavesReady(() => { void runner.pump(); })];
    this.timer = setInterval(() => { void runner.pump(); }, EDITOR_SAVES_POLL_MS);
    try {
      const status = await bridge.status();
      if (status.ok && this.started) this.apply(status.result);
    } catch { /* the next status event applies the sessions */ }
    void runner.pump();
  }

  shutdown(): void {
    this.started = false;
    for (const off of this.unsubscribers) off();
    this.unsubscribers = [];
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.runner?.stop();
    this.runner = null;
  }

  private apply(status: DesktopEditorStatus): void {
    this.sessions.set(status.sessions);
    const next = new Map(this.stopStates());
    for (const [itemId] of next) {
      const session = status.sessions.find((s) => s.itemId === itemId);
      if (session === undefined) next.delete(itemId); // it ended: the stop went through
      else if (session.state === 'needs-attention') next.set(itemId, 'refused');
    }
    this.stopStates.set(next);
  }

  /** Opens the note in the default app. Builds the payload from the replica; main derives every path. */
  async open(itemId: string): Promise<EditorOpenResult> {
    const bridge = this.bridge();
    if (bridge === undefined) return { ok: false, code: 'unavailable' };
    await this.start();
    let payload: DesktopMirrorPushPayload | null;
    try { payload = await this.makeSource().build(itemId); } catch { return { ok: false, code: 'unavailable' }; }
    if (payload === null) return { ok: false, code: 'unavailable' };
    if (payload.trashed) return { ok: false, code: 'trashed' };
    const result = await bridge.open(payload).catch(() => null);
    if (result === null) return { ok: false, code: 'unavailable' };
    if (!result.ok) return { ok: false, code: result.error.code };
    this.apply({ sessions: [...this.sessions().filter((s) => s.itemId !== itemId), result.result.session] });
    return { ok: true, reopened: result.result.reopened };
  }

  /** Stops the session of `itemId`. Without `discard` the last save goes back first; a save that cannot be applied keeps the session and says so (`refused`). */
  async stop(itemId: string, discard = false): Promise<void> {
    const bridge = this.bridge();
    if (bridge === undefined) return;
    const result = await bridge.stop(discard ? { itemId, discard: true } : { itemId }).catch(() => null);
    if (result === null || !result.ok) return;
    const next = new Map(this.stopStates());
    if (result.result.stopped) {
      next.delete(itemId);
      this.sessions.set(this.sessions().filter((s) => s.itemId !== itemId));
    } else next.set(itemId, this.sessionFor(itemId)?.state === 'needs-attention' ? 'refused' : 'stopping');
    this.stopStates.set(next);
  }

  /** The note was closed: the same as Stop editing (a save that cannot be applied keeps the session; the idle limit ends it). */
  closed(itemId: string): Promise<void> { return this.sessionFor(itemId) === undefined ? Promise.resolve() : this.stop(itemId); }
}
