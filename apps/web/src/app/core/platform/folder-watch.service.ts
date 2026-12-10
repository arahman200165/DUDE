import { inject as injectPlatformBridge } from '@angular/core';
import { PLATFORM_BRIDGE } from './platform-bridge.adapter';
import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import type {
  CaptureExistingPreview, CaptureImportResult, ChangeEvent, FolderWatchSettings, FolderWatchState, StartAtLoginSuggestion, TimelineQuery, WatchedFolder,
} from "@dude-devtools/contracts/fs/watch-types";

/**
 * Renderer mirror of the desktop's background folder watches (`apps/desktop/fs-watch-service.ts`,
 * Phase 29 Milestone 534). State lives in the main process so watching continues with the window
 * hidden to the tray; this service subscribes to changes and forwards edits over IPC.
 */
@Injectable({ providedIn: 'root' })
export class FolderWatchService {
  private readonly platformBridgePort = injectPlatformBridge(PLATFORM_BRIDGE);

  private readonly destroyRef = inject(DestroyRef);
  readonly state = signal<FolderWatchState | null>(null);
  readonly error = signal('');
  private unsubscribe: (() => void) | null = null;

  get available(): boolean { return !!this.platformBridgePort.get()?.fsWatch; }

  private get bridge() {
    const bridge = this.platformBridgePort.get()?.fsWatch;
    if (!bridge) throw new Error('Folder watching is available in Desktop DUDE-DevTools.');
    return bridge;
  }

  private async run(action: () => Promise<{ ok: true; value: FolderWatchState } | { ok: false; error: string }>): Promise<boolean> {
    try {
      const result = await action();
      if (!result.ok) { this.error.set(result.error); return false; }
      this.error.set('');
      this.state.set(result.value);
      return true;
    } catch (caught) { this.error.set(caught instanceof Error ? caught.message : String(caught)); return false; }
  }

  async load(): Promise<void> {
    if (!this.available) return;
    await this.run(() => this.bridge.get());
    if (!this.unsubscribe) {
      this.unsubscribe = this.bridge.onChanged((state) => this.state.set(state));
      this.destroyRef.onDestroy(() => this.unsubscribe?.());
    }
  }

  add(path: string, folder: Partial<WatchedFolder> = {}): Promise<boolean> { return this.run(() => this.bridge.add(path, folder)); }
  update(id: string, patch: Partial<WatchedFolder>): Promise<boolean> { return this.run(() => this.bridge.update(id, patch)); }
  remove(id: string): Promise<boolean> { return this.run(() => this.bridge.remove(id)); }
  setSettings(patch: Partial<FolderWatchSettings>): Promise<boolean> { return this.run(() => this.bridge.setSettings(patch)); }
  clearTimeline(id: string): Promise<boolean> { return this.run(() => this.bridge.clearTimeline(id)); }
  clearContent(id: string): Promise<boolean> { return this.run(() => this.bridge.clearContent(id)); }

  /** Capture to SaveSphere (Milestone 910): counts the files already in the folder; sends nothing. The error is the main process's fixed sentence. */
  async previewExisting(id: string): Promise<{ ok: true; value: CaptureExistingPreview } | { ok: false; error: string }> {
    return this.captureCall(() => this.bridge.previewExisting(id));
  }

  /** Sends exactly what the preview counted, only with its single-use token. */
  async importExisting(id: string, token: string): Promise<{ ok: true; value: CaptureImportResult } | { ok: false; error: string }> {
    return this.captureCall(() => this.bridge.importExisting(id, token));
  }

  async suggestStartAtLogin(): Promise<StartAtLoginSuggestion | null> {
    if (!this.available) return null;
    try {
      const result = await this.bridge.suggestStartAtLogin();
      return result.ok ? result.value : null;
    } catch { return null; }
  }

  private async captureCall<T>(call: () => Promise<{ ok: true; value: T } | { ok: false; error: string }>): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
    try {
      const result = await call();
      return result.ok ? { ok: true, value: result.value } : { ok: false, error: result.error };
    } catch (caught) { return { ok: false, error: caught instanceof Error ? caught.message : String(caught) }; }
  }

  async timeline(query: TimelineQuery): Promise<readonly ChangeEvent[]> {
    const result = await this.bridge.timeline(query);
    if (!result.ok) throw new Error(result.error);
    return result.value;
  }

  async content(id: string, hash: string): Promise<{ size: number; text: string | null; binary: boolean }> {
    const result = await this.bridge.content(id, hash);
    if (!result.ok) throw new Error(result.error);
    return result.value;
  }
}
