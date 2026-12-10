import { Component, computed, inject } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { vi } from 'vitest';
import { DEFAULT_FOLDER_CAPTURE_SETTINGS } from '@dude-devtools/contracts/fs/watch-types';
import type { CaptureExistingPreview, CaptureImportResult, FolderCaptureStatus, FolderWatchState, StartAtLoginSuggestion, WatchedFolderStatus } from '@dude-devtools/contracts/fs/watch-types';
import type { PlatformBridge } from '@dude-devtools/contracts/shared/models/platform-bridge.model';
import { PLATFORM_BRIDGE } from '../../core/platform/platform-bridge.adapter';
import { FolderWatchService } from '../../core/platform/folder-watch.service';
import { ShellChromeService } from '../../core/platform/shell-chrome.service';
import { WorkDeviceService } from '../../core/savesphere/savesphere-work-device.service';
import { WatchCapturePanel } from './watch-capture-panel';
import { WatchCaptureLoginOfferComponent } from './watch-capture-login-offer';

/** Spec helper for the Capture to SaveSphere controls: a stateful fake `fsWatch` bridge behind the real `FolderWatchService`, and a host that feeds each folder to the panel like the tool does. */

export const FOLDER_ID = 'folder-1';

export function captureStatus(over: Partial<FolderCaptureStatus> = {}): FolderCaptureStatus {
  return {
    folderId: FOLDER_ID, enabled: true, workLabel: false, phase: 'idle', captured: 0, newVersions: 0, skipped: 0, failed: 0, gone: 0, existingNotImported: 0, pending: 0, lastScanAt: null, lastError: null, progress: null, ...over,
  };
}

export function folderStatus(over: Partial<WatchedFolderStatus> = {}): WatchedFolderStatus {
  return {
    id: FOLDER_ID, path: 'C:\\Notes', label: 'Notes', enabled: true, notify: false, captureContent: false, exclude: [], addedAt: '2026-12-09T00:00:00.000Z', active: true, available: true, events: 0, contentBytes: 0, ...over,
  };
}

export function previewOf(over: Partial<CaptureExistingPreview> = {}): CaptureExistingPreview {
  return {
    folderId: FOLDER_ID, token: 'tok-1', expiresAt: new Date(Date.now() + 60_000).toISOString(), files: 12, bytes: 3 * 1024 * 1024, noteFiles: 4, skippedTooLarge: 1, skippedOther: 2, samples: ['a.md', 'docs/b.pdf'], truncated: false, consequence: 'remote-write', ...over,
  };
}

export const IMPORT_RESULT: CaptureImportResult = { folderId: FOLDER_ID, submitted: 12, skipped: 0, failed: 0 };

export interface FakeWatch {
  state: FolderWatchState;
  bridge: PlatformBridge['fsWatch'];
  update: ReturnType<typeof vi.fn>;
  setSettings: ReturnType<typeof vi.fn>;
  previewExisting: ReturnType<typeof vi.fn>;
  importExisting: ReturnType<typeof vi.fn>;
  suggestStartAtLogin: ReturnType<typeof vi.fn>;
  push(): void;
}

/** A bridge whose `update` applies the patch to its own state (capture on gives an idle status) and answers with the whole state, like the main process. */
export function fakeWatch(init: { watching?: boolean; folder?: Partial<WatchedFolderStatus>; suggestion?: StartAtLoginSuggestion } = {}): FakeWatch {
  const listeners: Array<(state: FolderWatchState) => void> = [];
  const fake = { state: { settings: { enabled: init.watching ?? true, notifyEveryMinutes: 5 }, folders: [folderStatus(init.folder)] } as FolderWatchState } as FakeWatch;
  const snapshot = (): { ok: true; value: FolderWatchState } => ({ ok: true, value: fake.state });
  fake.update = vi.fn(async (id: string, patch: Partial<WatchedFolderStatus>) => {
    fake.state = { ...fake.state, folders: fake.state.folders.map((folder) => {
      if (folder.id !== id) return folder;
      const capture = patch.capture ?? folder.capture;
      const next = { ...folder, ...patch, capture } as WatchedFolderStatus;
      return capture?.enabled ? { ...next, captureStatus: captureStatus({ existingNotImported: 5 }) } : { ...next, captureStatus: undefined };
    }) };
    return snapshot();
  });
  fake.setSettings = vi.fn(async (patch: { enabled?: boolean }) => { fake.state = { ...fake.state, settings: { ...fake.state.settings, ...patch } }; return snapshot(); });
  fake.previewExisting = vi.fn(async () => ({ ok: true as const, value: previewOf() }));
  fake.importExisting = vi.fn(async () => ({ ok: true as const, value: IMPORT_RESULT }));
  fake.suggestStartAtLogin = vi.fn(async () => ({ ok: true as const, value: init.suggestion ?? { supported: true, enabled: false, suggest: true } }));
  fake.push = () => listeners.forEach((listener) => listener(fake.state));
  fake.bridge = {
    get: async () => snapshot(),
    add: async () => snapshot(),
    update: fake.update as unknown as PlatformBridge['fsWatch']['update'],
    remove: async () => snapshot(),
    setSettings: fake.setSettings as unknown as PlatformBridge['fsWatch']['setSettings'],
    timeline: async () => ({ ok: true, value: [] }),
    clearTimeline: async () => snapshot(),
    clearContent: async () => snapshot(),
    content: async () => ({ ok: false, error: 'not-found' }),
    onChanged: (callback) => { listeners.push(callback); return () => undefined; },
    captureList: async () => ({ ok: true, value: fake.state.folders }),
    previewExisting: fake.previewExisting as unknown as PlatformBridge['fsWatch']['previewExisting'],
    importExisting: fake.importExisting as unknown as PlatformBridge['fsWatch']['importExisting'],
    getCaptureStatus: async () => ({ ok: false, error: 'not-found' }),
    suggestStartAtLogin: fake.suggestStartAtLogin as unknown as PlatformBridge['fsWatch']['suggestStartAtLogin'],
  };
  return fake;
}

@Component({
  imports: [WatchCapturePanel, WatchCaptureLoginOfferComponent],
  template: `<app-watch-capture-login-offer />@for (folder of folders(); track folder.id) { <app-watch-capture-panel [folder]="folder" [watching]="watching()" /> }`,
})
export class PanelHost {
  private readonly watch = inject(FolderWatchService);
  protected readonly folders = computed(() => this.watch.state()?.folders ?? []);
  protected readonly watching = computed(() => this.watch.state()?.settings.enabled ?? false);
}

export const byId = (root: ParentNode, id: string): HTMLElement | null => root.querySelector(`[data-testid="${id}"]`);

export async function settle(fixture: ComponentFixture<unknown>): Promise<void> {
  for (let i = 0; i < 6; i += 1) { await Promise.resolve(); await fixture.whenStable(); fixture.detectChanges(); }
}

export function click(el: HTMLElement | null): void {
  if (!el) throw new Error('element not found');
  el.click();
}

export function typeInto(el: HTMLElement | null, value: string): void {
  if (!el) throw new Error('element not found');
  (el as HTMLInputElement).value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

export async function setupPanel(options: { watching?: boolean; folder?: Partial<WatchedFolderStatus>; workDevice?: boolean; suggestion?: StartAtLoginSuggestion; setLaunchOnLogin?: () => Promise<{ ok: boolean }>; keepStorage?: boolean } = {}) {
  if (!options.keepStorage) localStorage.clear();
  TestBed.resetTestingModule();
  const watch = fakeWatch({ watching: options.watching, folder: options.folder, suggestion: options.suggestion });
  const setLaunchOnLogin = vi.fn(options.setLaunchOnLogin ?? (async () => ({ ok: true })));
  TestBed.configureTestingModule({
    providers: [
      { provide: PLATFORM_BRIDGE, useValue: { get: () => ({ fsWatch: watch.bridge }) } },
      { provide: ShellChromeService, useValue: { setLaunchOnLogin, getLaunchOnLogin: async () => false } },
    ],
  });
  if (options.workDevice) TestBed.inject(WorkDeviceService).enabled.set(true);
  const service = TestBed.inject(FolderWatchService);
  await service.load();
  const fixture = TestBed.createComponent(PanelHost);
  fixture.detectChanges();
  await settle(fixture);
  return { fixture, el: fixture.nativeElement as HTMLElement, watch, setLaunchOnLogin, service };
}

export { DEFAULT_FOLDER_CAPTURE_SETTINGS };
