import { Injectable, computed, inject, signal } from '@angular/core';
import type { StartAtLoginSuggestion } from '@dude-devtools/contracts/fs/watch-types';
import { FolderWatchService } from '../platform/folder-watch.service';
import { ShellChromeService } from '../platform/shell-chrome.service';
import { PersistenceService } from '../persistence/persistence.service';
import { shouldOfferStartAtLogin } from './savesphere-watch-capture';

/**
 * The start-at-login offer of watched-folder capture (32-SS3, Milestone 910 part B; PD-194). It never turns the desktop's existing "start when I sign in" setting on by itself: the owner
 * answers "Turn on" (the shell's own `setLaunchOnLogin`) or "Not now", which is remembered on this device (`__device__:watchCaptureLoginOffer`, `device` scope, never synced).
 */
@Injectable({ providedIn: 'root' })
export class WatchCaptureLoginOffer {
  private readonly watch = inject(FolderWatchService);
  private readonly chrome = inject(ShellChromeService);

  readonly dismissed = inject(PersistenceService).signal('__device__', 'watchCaptureLoginOffer', 'local', false, { writeDefault: false });
  readonly suggestion = signal<StartAtLoginSuggestion | null>(null);
  readonly error = signal('');
  readonly busy = signal(false);

  private readonly anyCaptureOn = computed(() => (this.watch.state()?.folders ?? []).some((folder) => folder.capture?.enabled === true));
  readonly visible = computed(() => shouldOfferStartAtLogin({ suggestion: this.suggestion(), dismissed: this.dismissed(), anyCaptureOn: this.anyCaptureOn() }));

  /** Asks the main process whether the setting is supported and still off. Called when the page opens and after capture is turned on for a folder. */
  async refresh(): Promise<void> {
    this.suggestion.set(await this.watch.suggestStartAtLogin());
  }

  async turnOn(): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    try {
      const result = await this.chrome.setLaunchOnLogin(true);
      if (!result.ok) this.error.set('Windows did not allow DUDE-DevTools to start at sign-in. You can try again in Settings.');
      await this.refresh();
    } catch {
      this.error.set('Windows did not allow DUDE-DevTools to start at sign-in. You can try again in Settings.');
    } finally { this.busy.set(false); }
  }

  notNow(): void {
    this.dismissed.set(true);
  }
}
