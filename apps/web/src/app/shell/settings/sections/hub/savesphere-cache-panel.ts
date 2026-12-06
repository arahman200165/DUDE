import { Component, inject, signal } from '@angular/core';
import { SAVESPHERE_CACHE_MAX_ITEMS, SAVESPHERE_CACHE_TTL_MS } from '../../../../core/savesphere/savesphere-read-cache';
import { SaveSphereCacheService } from '../../../../core/savesphere/savesphere-cache.service';
import { SAVESPHERE } from '../../../../core/savesphere/savesphere.token';

const TTL_DAYS = Math.round(SAVESPHERE_CACHE_TTL_MS / 86_400_000);

/**
 * Environment & Hub > "Keep a cached copy of my recent notes on this browser" (Milestone 875, chunk B; PD-172, the SaveSphere amendment of PD-053). Off by default
 * and per browser (`__device__:saveSphereReadCache`, never synced). Shown only where SaveSphere reads from a Hub (the Hub-served web page). The wording says what
 * is stored, for how long and when it is wiped, and "Clear cached copy now" empties it without turning the setting off.
 */
@Component({
  selector: 'app-savesphere-cache-panel',
  template: `
    @if (shown) {
      <div data-setting class="flex flex-col gap-1" data-testid="savesphere-cache">
        <label class="flex items-start gap-2 text-ui text-text">
          <input type="checkbox" class="mt-0.5 accent-accent" data-testid="savesphere-cache-toggle" [checked]="cache.enabled()" (change)="onToggle($event)" />
          <span>Keep a cached copy of my recent SaveSphere notes on this browser</span>
        </label>
        <p class="pl-6 text-ui text-text-muted" data-testid="savesphere-cache-hint">
          Off by default. When on, this browser keeps the list rows (title, tags, collections, pinned, archived and review flags and dates) of up to {{ maxItems }} notes and files
          you recently opened or listed, so the list can still be browsed and filtered by title and tag when your Hub cannot be reached. It never keeps note text, attachments or
          the vault, and it cannot edit anything offline. A row not confirmed by your Hub for {{ ttlDays }} days is deleted. The copy is wiped when you sign out, when you reset or
          clear this device, when your Hub session expires and when you turn this off. It is kept in this browser's own database and never in the app's offline files.
        </p>
        <div class="flex flex-wrap items-center gap-2 pl-6">
          <button type="button" class="dude-chip dude-chip-off" data-testid="savesphere-cache-clear" [disabled]="clearing()" (click)="clear()">Clear cached copy now</button>
          <span class="text-ui-xs text-text-muted" role="status" aria-live="polite" data-testid="savesphere-cache-status">{{ status() }}</span>
        </div>
      </div>
    }
  `,
})
export class SaveSphereCachePanel {
  protected readonly cache = inject(SaveSphereCacheService);
  protected readonly shown = inject(SAVESPHERE).kind === 'hub-web' && this.cache.supported;
  protected readonly maxItems = SAVESPHERE_CACHE_MAX_ITEMS;
  protected readonly ttlDays = TTL_DAYS;
  protected readonly clearing = signal(false);
  protected readonly status = signal('');

  protected onToggle(event: Event): void {
    const on = (event.target as HTMLInputElement).checked;
    this.status.set(on ? 'On. Lists you open from now on are kept on this browser.' : 'Off. The cached copy was deleted.');
    this.cache.enabled.set(on);
  }

  protected async clear(): Promise<void> {
    this.clearing.set(true);
    try {
      await this.cache.clearNow();
      this.status.set('Cached copy cleared.');
    } finally {
      this.clearing.set(false);
    }
  }
}
