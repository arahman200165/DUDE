import { Injectable, computed, inject, signal, type Signal } from '@angular/core';
import type { SaveSphereLocalStatus } from '@dude-devtools/contracts';
import { SyncStatusService } from '../sync/sync-status.service';
import {
  IDLE, boundsOf, budgetText, canConfirm, describeReplica, flowIsBusy, formatBudget, hasLocalCopy, parseBudgetGiB, reduceReplicaFlow, statusFacts, summarizePreview, unsentEdits,
  type ReplicaFlow, type ReplicaFlowEvent,
} from './savesphere-replica-settings';
import { SaveSphereError, type SaveSphereReplicaFacet } from './savesphere.port';
import { SAVESPHERE } from './savesphere.token';
import { formatBytes } from './savesphere-view-model';

/**
 * State and actions of Settings > Sync > SaveSphere on a desktop (Milestone 878, chunk B2; PD-171). It owns the flow of `savesphere-replica-settings.ts` and calls the
 * replica facet of the desktop port; nothing is downloaded until `confirm` runs from a preview that is current for the budget and fits (the reducer refuses every other
 * path, and the confirmation-boundary spec pins it). On any other host `supported` is false and nothing here is shown. Failure text is always a fixed sentence
 * (`SaveSphereError`); `message` is the polite live region's text and `error` the alert's.
 */
@Injectable({ providedIn: 'root' })
export class SaveSphereReplicaService {
  private readonly facet = inject(SAVESPHERE).replica ?? null;
  private readonly sync = inject(SyncStatusService);

  readonly supported = this.facet !== null;
  readonly status: Signal<SaveSphereLocalStatus | null> = this.facet?.status ?? signal<SaveSphereLocalStatus | null>(null).asReadonly();

  private readonly flowState = signal<ReplicaFlow>(IDLE);
  private readonly actingState = signal<'sync' | 'budget' | 'disable' | null>(null);
  private readonly messageState = signal('');
  private readonly errorState = signal<string | null>(null);
  private readonly budgetErrorState = signal<string | null>(null);

  readonly flow = this.flowState.asReadonly();
  /** `sync`, `budget` or `disable` while that one action runs. */
  readonly acting = this.actingState.asReadonly();
  readonly message = this.messageState.asReadonly();
  readonly error = this.errorState.asReadonly();
  readonly budgetError = this.budgetErrorState.asReadonly();
  /** The text in the budget box while a preview is open, and the budget edit box otherwise. */
  readonly budgetDraft = signal('');

  readonly headline = computed(() => describeReplica(this.status()));
  readonly facts = computed(() => {
    const status = this.status();
    return status === null || !status.enabled ? [] : statusFacts(status);
  });
  readonly busy = computed(() => flowIsBusy(this.flowState()) || this.actingState() !== null);
  readonly confirmable = computed(() => canConfirm(this.flowState()) && !this.busy());
  readonly summary = computed(() => {
    const flow = this.flowState();
    return flow.step === 'preview' || flow.step === 'starting' ? summarizePreview(flow.preview) : null;
  });
  readonly hasCopy = computed(() => hasLocalCopy(this.status()));
  readonly unsent = computed(() => unsentEdits(this.status()));

  // ---- Enable, preview, budget, confirm -----------------------------------------------------------------------------------------------------------

  /** Step one: turn the category on, open the copy and ask for the preview. Downloads nothing. */
  async startEnable(): Promise<void> {
    if (this.facet === null || this.flowState().step !== 'idle') return;
    this.begin({ type: 'enable-clicked' });
    try {
      await this.sync.setCategory('savesphere', true);
      if (this.sync.status()?.categories.savesphere !== true) throw new Error('category');
      const { preview } = await this.facet.enable();
      this.dispatch({ type: 'preview-ready', preview });
      this.budgetDraft.set(budgetText(preview.budgetBytes));
      this.messageState.set(`Preview ready. ${summarizePreview(preview).fitSentence} Nothing has been downloaded.`);
    } catch (error) {
      this.fail(error, 'SaveSphere could not be turned on for this device. Check the sync status above, then try again.');
    }
  }

  /** The owner typed a budget: valid text updates the flow (and makes the shown preview stale until refreshed), invalid text says why. */
  editBudget(text: string): void {
    this.budgetDraft.set(text);
    const parsed = parseBudgetGiB(text, boundsOf(this.previewOrNull()));
    if (!parsed.ok) {
      this.budgetErrorState.set(parsed.message);
      return;
    }
    this.budgetErrorState.set(null);
    this.dispatch({ type: 'budget-edited', budgetBytes: parsed.bytes });
  }

  /** Re-asks the preview for the budget in the box (the numbers that fit depend on it). Still downloads nothing. */
  async refreshPreview(): Promise<void> {
    const flow = this.flowState();
    if (this.facet === null || flow.step !== 'preview' || flow.refreshing) return;
    const parsed = parseBudgetGiB(this.budgetDraft(), boundsOf(flow.preview));
    if (!parsed.ok) {
      this.budgetErrorState.set(parsed.message);
      return;
    }
    this.begin({ type: 'refresh-clicked' });
    try {
      const { preview } = await this.facet.enable(parsed.bytes);
      this.dispatch({ type: 'preview-ready', preview });
      this.messageState.set(`Preview updated for ${formatBudget(preview.budgetBytes)}. ${summarizePreview(preview).fitSentence}`);
    } catch (error) {
      this.fail(error, 'The preview could not be updated. Try again.');
    }
  }

  /** The only call that starts the first download, and only from a current, fitting preview. */
  async confirm(): Promise<void> {
    const flow = this.flowState();
    if (this.facet === null || !canConfirm(flow) || flow.step !== 'preview') return;
    const budgetBytes = flow.budgetBytes;
    this.begin({ type: 'confirm-clicked' });
    try {
      await this.facet.confirm(budgetBytes);
      this.dispatch({ type: 'confirmed' });
      this.messageState.set(`SaveSphere is copying to this device with a ${formatBudget(budgetBytes)} budget. It appears in the sidebar once the first sync has set up.`);
    } catch (error) {
      this.fail(error, 'The copy could not be started. Nothing was downloaded; try again.');
    }
  }

  cancel(): void {
    if (flowIsBusy(this.flowState())) return;
    this.dispatch({ type: 'cancel' });
    this.errorState.set(null);
    this.budgetErrorState.set(null);
    this.messageState.set('Cancelled. Nothing was downloaded.');
  }

  // ---- Running copy: sync now, budget, disable -----------------------------------------------------------------------------------------------------

  async syncNow(): Promise<void> {
    await this.act('sync', async (facet) => {
      await facet.syncNow();
      this.messageState.set('Sync requested.');
    }, 'Sync could not be started.');
  }

  /** Applies a new budget (the Hub's bounds). A smaller one evicts the least recently used unpinned attachments, never notes or metadata. */
  async applyBudget(text: string): Promise<void> {
    const parsed = parseBudgetGiB(text, boundsOf(null));
    if (!parsed.ok) {
      this.budgetErrorState.set(parsed.message);
      return;
    }
    this.budgetErrorState.set(null);
    await this.act('budget', async (facet) => {
      await facet.setBudget(parsed.bytes);
      this.messageState.set(`Budget set to ${formatBudget(parsed.bytes)}. If it is smaller than what is stored, the least recently used attachments are removed from this device; notes and metadata never are.`);
    }, 'The budget could not be changed.');
  }

  /** Stops syncing and keeps the local copy and every unsent edit. */
  async turnOff(): Promise<void> {
    await this.act('disable', async (facet) => {
      const status = await facet.disable();
      const kept = status.localCopy.exists ? ` The local copy (${formatBytes(status.localCopy.bytes)}) stays on this device.` : '';
      this.messageState.set(`SaveSphere sync is off.${kept} Delete it below if you no longer want it here.`);
    }, 'SaveSphere could not be turned off.');
  }

  // ---- Delete the local copy (two steps) ------------------------------------------------------------------------------------------------------------

  /** Step one only opens the explanation; nothing is deleted. */
  askWipe(): void {
    if (this.facet === null || this.flowState().step !== 'idle') return;
    this.errorState.set(null);
    this.dispatch({ type: 'wipe-clicked', unsent: this.unsent() });
  }

  /** Step two (and, when edits were unsent, a third explicit confirmation naming them): deletes the copy. The Hub's data is untouched. */
  async confirmWipe(): Promise<void> {
    const flow = this.flowState();
    if (this.facet === null || (flow.step !== 'wipe-confirm' && flow.step !== 'wipe-discard-confirm')) return;
    const discard = flow.step === 'wipe-discard-confirm';
    this.begin({ type: 'wipe-confirmed' });
    try {
      const outcome = await this.facet.wipe(discard ? { discardPending: true } : {});
      if (outcome === 'kept') {
        this.dispatch({ type: 'wipe-kept' });
        this.messageState.set('Some edits have not reached the Hub yet, so nothing was deleted. Choose whether to discard them.');
        return;
      }
      this.dispatch({ type: 'wiped' });
      this.messageState.set('The local SaveSphere copy was deleted from this device. Nothing on the Hub was changed.');
    } catch (error) {
      this.fail(error, 'The local copy could not be deleted. Nothing was changed.');
    }
  }

  /** Leaving the page drops an open, idle preview or delete question so a stale one is never waiting. */
  leave(): void {
    if (!flowIsBusy(this.flowState())) this.dispatch({ type: 'cancel' });
    this.messageState.set('');
    this.errorState.set(null);
    this.budgetErrorState.set(null);
  }

  // ---- Internals -------------------------------------------------------------------------------------------------------------------------------------

  private previewOrNull() {
    const flow = this.flowState();
    return flow.step === 'preview' || flow.step === 'starting' ? flow.preview : null;
  }

  private dispatch(event: ReplicaFlowEvent): void {
    this.flowState.update((flow) => reduceReplicaFlow(flow, event));
  }

  private begin(event: ReplicaFlowEvent): void {
    this.errorState.set(null);
    this.messageState.set('');
    this.dispatch(event);
  }

  private fail(error: unknown, fallback: string): void {
    this.dispatch({ type: 'failed' });
    const mapped = error instanceof SaveSphereError ? error.message : fallback;
    this.errorState.set(mapped);
  }

  private async act(kind: 'sync' | 'budget' | 'disable', run: (facet: SaveSphereReplicaFacet) => Promise<void>, fallback: string): Promise<void> {
    if (this.facet === null || this.actingState() !== null) return;
    this.actingState.set(kind);
    this.errorState.set(null);
    this.messageState.set('');
    try {
      await run(this.facet);
    } catch (error) {
      this.errorState.set(error instanceof SaveSphereError ? error.message : fallback);
    } finally {
      this.actingState.set(null);
    }
  }
}
