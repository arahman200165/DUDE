import { Injectable, inject, signal } from '@angular/core';
import type { SaveSphereInboxCount, SaveSphereInboxEntry } from '@dude-devtools/contracts/hub';
import { mapSaveSphereError } from './savesphere-errors';
import { HOME_UNAVAILABLE_MESSAGE, clampHomeLimit, type HomeLoadStatus } from './savesphere-home';
import { EMPTY_INBOX_COUNT } from './savesphere-inbox';
import type { SaveSphereError } from './savesphere.port';
import { SAVESPHERE } from './savesphere.token';

export interface HomeInboxState {
  readonly status: HomeLoadStatus;
  readonly count: SaveSphereInboxCount;
  /** The latest untriaged items, newest first. */
  readonly entries: readonly SaveSphereInboxEntry[];
  readonly error: SaveSphereError | null;
}

export const EMPTY_HOME_INBOX: HomeInboxState = { status: 'idle', count: EMPTY_INBOX_COUNT, entries: [], error: null };

export const HOME_INBOX_EMPTY_MESSAGE = 'Your inbox is empty. Capture something to see it here.';
export const HOME_INBOX_UNAVAILABLE_MESSAGE = HOME_UNAVAILABLE_MESSAGE;

/**
 * What the Home "Inbox" panel shows (32-SS3, Milestone 899 part B): the count of untriaged items and the latest few, read through the `SAVESPHERE` port. Like `SaveSphereHomeStore` it is independent
 * of `SaveSphereInboxStore` (whose filters, selection and list belong to the inbox page), keeps nothing in browser storage, loads when the panel mounts (a panel the owner has not placed never calls
 * the Hub), keeps the previous rows while a reload runs and lets the newest request win. Hub web only (`capabilities.inbox`).
 */
@Injectable({ providedIn: 'root' })
export class SaveSphereHomeInboxStore {
  private readonly port = inject(SAVESPHERE);
  private readonly state = signal<HomeInboxState>(EMPTY_HOME_INBOX);
  private request = 0;

  readonly inbox = this.state.asReadonly();
  readonly available: boolean = this.port.available && this.port.capabilities.inbox;

  async load(limit: number): Promise<void> {
    const request = ++this.request;
    if (!this.available) {
      this.state.set({ ...EMPTY_HOME_INBOX, status: 'unavailable' });
      return;
    }
    this.state.update((s) => ({ ...s, status: 'loading', error: null }));
    try {
      const [count, page] = await Promise.all([this.port.inboxCount(), this.port.inboxList({ tab: 'all', snoozed: 'hide', limit: clampHomeLimit(limit) })]);
      if (request !== this.request) return;
      this.state.set({ status: 'loaded', count, entries: page.entries, error: null });
    } catch (error) {
      if (request !== this.request) return;
      this.state.set({ ...EMPTY_HOME_INBOX, status: 'error', error: mapSaveSphereError(error) });
    }
  }
}
