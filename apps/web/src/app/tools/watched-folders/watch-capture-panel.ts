import { Component, DestroyRef, computed, effect, inject, input, signal } from '@angular/core';
import type { WatchedFolderStatus } from '@dude-devtools/contracts/fs/watch-types';
import { EmployerPolicyReminder } from '../../shared/components/employer-policy-reminder/employer-policy-reminder';
import { FolderWatchService } from '../../core/platform/folder-watch.service';
import { WorkDeviceService } from '../../core/savesphere/savesphere-work-device.service';
import { WatchCaptureLoginOffer } from '../../core/savesphere/savesphere-watch-capture-login.service';
import {
  IMPORT_CLOSED, IMPORT_DECLINE_LABEL, PREVIEW_CONFIRM_NOTE, PREVIEW_EXPIRED_NOTE, SIZE_UNITS, SKIPPED_NOTE, WATCH_CAPTURE_GLOBS_CHANGE_NOTE, WATCH_CAPTURE_GLOBS_NOTE, WATCH_CAPTURE_READONLY_NOTE,
  canStartImport, canStartPreview, captureReminderRequired, captureStatusView, checkCaptureDraft, checkCaptureEnable, diffDraft, draftFromSettings, enableCopy, importResultView, previewView, settingsFrom,
  type CaptureDraft, type CaptureTone, type ImportFlow, type SizeUnit,
} from '../../core/savesphere/savesphere-watch-capture';

let nextPanelId = 0;

const TONE_CLASS: Readonly<Record<CaptureTone, string>> = { off: 'text-text-muted', ok: 'text-success', busy: 'text-accent', warn: 'text-warning', error: 'text-error' };

/**
 * The per-folder **Capture to SaveSphere** controls of Watched Folders (32-SS3, Milestone 910 part B; PD-194, PD-193): the on/off switch behind the employer-policy reminder, the include and
 * exclude editors and size limit, the status words, and the existing-files preview with its explicit, once-only import (class `remote-write`). Every rule is in
 * `core/savesphere/savesphere-watch-capture.ts`; this component only holds the signals and calls the bridge through `FolderWatchService`.
 */
@Component({
  selector: 'app-watch-capture-panel',
  imports: [EmployerPolicyReminder],
  templateUrl: './watch-capture-panel.html',
})
export class WatchCapturePanel {
  readonly folder = input.required<WatchedFolderStatus>();
  /** The global Background watching switch (capture runs only while it is on). */
  readonly watching = input.required<boolean>();

  protected readonly watch = inject(FolderWatchService);
  private readonly work = inject(WorkDeviceService);
  private readonly login = inject(WatchCaptureLoginOffer);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly id = `watch-capture-${nextPanelId++}`;
  protected readonly units = SIZE_UNITS;
  protected readonly readonlyNote = WATCH_CAPTURE_READONLY_NOTE;
  protected readonly globsNote = WATCH_CAPTURE_GLOBS_NOTE;
  protected readonly globsChangeNote = WATCH_CAPTURE_GLOBS_CHANGE_NOTE;
  protected readonly skippedNote = SKIPPED_NOTE;
  protected readonly confirmNote = PREVIEW_CONFIRM_NOTE;
  protected readonly expiredNote = PREVIEW_EXPIRED_NOTE;
  protected readonly declineLabel = IMPORT_DECLINE_LABEL;
  protected readonly toneClass = TONE_CLASS;

  protected readonly draft = signal<CaptureDraft>(draftFromSettings(undefined));
  protected readonly dirty = signal(false);
  protected readonly setupOpen = signal(false);
  protected readonly acknowledged = signal(false);
  protected readonly confirmOff = signal(false);
  protected readonly busy = signal(false);
  protected readonly message = signal('');
  protected readonly existingPrompt = signal(false);
  protected readonly flow = signal<ImportFlow>(IMPORT_CLOSED);
  private readonly nowMs = signal(Date.now());
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;

  protected readonly enabled = computed(() => this.folder().capture?.enabled === true);
  protected readonly reminderNeeded = computed(() => captureReminderRequired(this.work.enabled()));
  protected readonly copy = computed(() => enableCopy(this.watching()));
  protected readonly check = computed(() => checkCaptureDraft(this.draft()));
  protected readonly errors = computed(() => { const check = this.check(); return check.ok ? {} : check.errors; });
  protected readonly diff = computed(() => { const check = this.check(); return check.ok ? diffDraft(this.folder().capture, check) : null; });
  protected readonly status = computed(() => captureStatusView(this.folder().captureStatus, {
    settingEnabled: this.enabled(), globalWatching: this.watching(), folderOn: this.folder().enabled, folderAvailable: this.folder().available,
  }));
  protected readonly preview = computed(() => { const flow = this.flow(); return flow.kind === 'preview' ? previewView(flow.preview, this.nowMs()) : null; });
  protected readonly result = computed(() => { const flow = this.flow(); return flow.kind === 'done' ? importResultView(flow.result) : null; });
  protected readonly listing = computed(() => this.folder().captureStatus?.phase === 'baseline' || this.folder().captureStatus === undefined);
  protected readonly existingCount = computed(() => this.folder().captureStatus?.existingNotImported ?? 0);
  protected readonly canPreview = computed(() => canStartPreview(this.flow()) && !this.listing() && !this.busy());

  constructor() {
    // Follow the saved settings until the owner starts editing; a push from the main process never overwrites a draft in progress.
    effect(() => {
      const saved = this.folder().capture;
      if (!this.dirty()) this.draft.set(draftFromSettings(saved));
    });
    this.destroyRef.onDestroy(() => { if (this.expiryTimer !== null) clearTimeout(this.expiryTimer); });
  }

  protected setDraft(patch: Partial<CaptureDraft>): void {
    this.dirty.set(true);
    this.draft.update((draft) => ({ ...draft, ...patch }));
  }

  protected setUnit(event: Event): void { this.setDraft({ sizeUnit: (event.target as HTMLSelectElement).value as SizeUnit }); }
  protected value(event: Event): string { return (event.target as HTMLInputElement | HTMLTextAreaElement).value; }

  protected openSetup(): void {
    this.message.set('');
    this.acknowledged.set(false);
    this.setupOpen.set(true);
  }

  protected cancelSetup(): void {
    this.setupOpen.set(false);
    this.acknowledged.set(false);
    this.message.set('');
  }

  /** Turns capture on with the settings in the editors: the reminder's acknowledgement first (a Work device), then background watching if it is off. Lists existing files; sends nothing. */
  protected async enable(): Promise<void> {
    if (this.busy()) return;
    const allowed = checkCaptureEnable({ workDevice: this.work.enabled(), acknowledged: this.acknowledged() });
    if (!allowed.ok) { this.message.set(allowed.message); return; }
    const check = this.check();
    if (!check.ok) { this.message.set('Fix the highlighted fields first.'); return; }
    this.busy.set(true);
    this.message.set('');
    try {
      if (!this.watching() && !(await this.watch.setSettings({ enabled: true }))) { this.message.set(this.watch.error() || 'Background watching could not be turned on.'); return; }
      if (await this.watch.update(this.folder().id, { capture: settingsFrom(check, true) })) {
        this.setupOpen.set(false);
        this.acknowledged.set(false);
        this.dirty.set(false);
        this.flow.set(IMPORT_CLOSED);
        this.existingPrompt.set(true);
        void this.login.refresh();
      } else this.message.set(this.watch.error());
    } finally { this.busy.set(false); }
  }

  protected async saveSettings(): Promise<void> {
    const check = this.check();
    if (this.busy() || !check.ok) return;
    this.busy.set(true);
    this.message.set('');
    try {
      if (await this.watch.update(this.folder().id, { capture: settingsFrom(check, this.enabled()) })) { this.dirty.set(false); this.flow.set(IMPORT_CLOSED); this.existingPrompt.set(this.diff()?.globsChanged === true); }
      else this.message.set(this.watch.error());
    } finally { this.busy.set(false); }
  }

  protected discardDraft(): void {
    this.dirty.set(false);
    this.draft.set(draftFromSettings(this.folder().capture));
    this.message.set('');
  }

  protected async disable(): Promise<void> {
    if (this.busy()) return;
    const saved = this.folder().capture;
    if (!saved) return;
    this.busy.set(true);
    try {
      if (await this.watch.update(this.folder().id, { capture: { ...saved, enabled: false } })) {
        this.confirmOff.set(false);
        this.flow.set(IMPORT_CLOSED);
        this.existingPrompt.set(false);
        this.dirty.set(false);
      } else this.message.set(this.watch.error());
    } finally { this.busy.set(false); }
  }

  /** Step one of the import: counts the existing files and shows them. Nothing is sent. */
  protected async previewExisting(): Promise<void> {
    if (!this.canPreview()) return;
    this.flow.set({ kind: 'previewing' });
    const result = await this.watch.previewExisting(this.folder().id);
    if (!result.ok) { this.flow.set({ kind: 'failed', message: result.error }); return; }
    this.nowMs.set(Date.now());
    this.flow.set({ kind: 'preview', preview: result.value });
    if (this.expiryTimer !== null) clearTimeout(this.expiryTimer);
    const wait = Date.parse(result.value.expiresAt) - Date.now();
    if (Number.isFinite(wait)) this.expiryTimer = setTimeout(() => this.nowMs.set(Date.now()), Math.max(0, wait) + 50);
  }

  /** Step two: the one gesture that sends. The flow moves to `importing` before anything is awaited, so a second click finds it busy and does nothing. */
  protected async importExisting(): Promise<void> {
    const current = this.flow();
    if (!canStartImport(current, Date.now())) { this.nowMs.set(Date.now()); return; }
    this.flow.set({ kind: 'importing' });
    this.existingPrompt.set(false);
    const result = await this.watch.importExisting(this.folder().id, current.preview.token);
    this.flow.set(result.ok ? { kind: 'done', result: result.value } : { kind: 'failed', message: result.error });
  }

  protected cancelPreview(): void {
    if (this.flow().kind === 'importing') return;
    this.flow.set(IMPORT_CLOSED);
  }

  protected declineImport(): void {
    this.existingPrompt.set(false);
    this.flow.set(IMPORT_CLOSED);
  }
}
