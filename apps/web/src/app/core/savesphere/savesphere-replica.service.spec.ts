import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import type { SaveSphereLocalStatus } from '@dude-devtools/contracts';
import { SyncStatusService } from '../sync/sync-status.service';
import { SaveSphereError, type SaveSphereReplicaFacet } from './savesphere.port';
import { SAVESPHERE } from './savesphere.token';
import { SaveSphereReplicaService } from './savesphere-replica.service';
import { GIB, MIB, replicaPreview, replicaStatus } from './testing/replica-fixtures';

function setup(initial: Partial<SaveSphereLocalStatus> = { phase: 'category-off', categoryEnabled: false, enabled: false, confirmed: false }, categoryOn = true) {
  const status = signal<SaveSphereLocalStatus | null>(replicaStatus(initial));
  const facet = {
    status: status.asReadonly(),
    refreshStatus: vi.fn(async () => undefined),
    subscribe: vi.fn(() => () => undefined),
    enable: vi.fn(async (budgetBytes?: number) => ({ status: status() as SaveSphereLocalStatus, preview: replicaPreview({ budgetBytes: budgetBytes ?? 10 * GIB }) })),
    confirm: vi.fn(async (_budget?: number) => status() as SaveSphereLocalStatus),
    disable: vi.fn(async () => status() as SaveSphereLocalStatus),
    wipe: vi.fn(async (_options?: { discardPending?: boolean }): Promise<'wiped' | 'kept'> => 'wiped'),
    setBudget: vi.fn(async (_bytes: number) => status() as SaveSphereLocalStatus),
    syncNow: vi.fn(async () => status() as SaveSphereLocalStatus),
    listFailedOps: vi.fn(async () => []),
    dismissOp: vi.fn(async () => undefined),
    saveStatus: vi.fn(async () => ({ state: 'saved-to-hub' as const, outstanding: 0 })),
    readAttachment: vi.fn(),
  } satisfies SaveSphereReplicaFacet;
  const sync = { setCategory: vi.fn(async () => undefined), status: signal({ categories: { savesphere: categoryOn } }) };
  TestBed.configureTestingModule({ providers: [{ provide: SAVESPHERE, useValue: { replica: facet } }, { provide: SyncStatusService, useValue: sync }] });
  return { service: TestBed.inject(SaveSphereReplicaService), facet, sync, status };
}

describe('SaveSphereReplicaService (Settings > Sync > SaveSphere)', () => {
  it('is unsupported without a replica facet', () => {
    TestBed.configureTestingModule({ providers: [{ provide: SAVESPHERE, useValue: {} }, { provide: SyncStatusService, useValue: {} }] });
    const service = TestBed.inject(SaveSphereReplicaService);
    expect(service.supported).toBe(false);
    expect(service.status()).toBeNull();
  });

  describe('confirmation boundary: nothing downloads before an explicit confirm', () => {
    it('enable turns the category on and previews, and never confirms', async () => {
      const { service, facet, sync } = setup();
      await service.startEnable();
      expect(sync.setCategory).toHaveBeenCalledWith('savesphere', true);
      expect(facet.enable).toHaveBeenCalledTimes(1);
      expect(facet.confirm).not.toHaveBeenCalled();
      expect(service.flow()).toMatchObject({ step: 'preview', budgetBytes: 10 * GIB });
      expect(service.budgetDraft()).toBe('10');
      expect(service.message()).toContain('Nothing has been downloaded');
      expect(service.confirmable()).toBe(true);
    });

    it('confirm sends the budget the preview was made for, once, and only from a current preview', async () => {
      const { service, facet } = setup();
      await service.confirm();
      expect(facet.confirm).not.toHaveBeenCalled(); // idle: nothing to confirm
      await service.startEnable();
      service.editBudget('2');
      await service.confirm();
      expect(facet.confirm).not.toHaveBeenCalled(); // stale preview
      await service.refreshPreview();
      expect(facet.enable).toHaveBeenLastCalledWith(2 * GIB);
      await service.confirm();
      expect(facet.confirm).toHaveBeenCalledTimes(1);
      expect(facet.confirm).toHaveBeenCalledWith(2 * GIB);
      expect(service.flow().step).toBe('idle');
      expect(service.message()).toContain('2 GiB budget');
      await service.confirm();
      expect(facet.confirm).toHaveBeenCalledTimes(1);
    });

    it('a preview that does not fit the notes and metadata cannot be confirmed', async () => {
      const { service, facet } = setup();
      facet.enable.mockResolvedValueOnce({ status: replicaStatus(), preview: replicaPreview({ fits: false, allFits: false, overByBytes: MIB }) });
      await service.startEnable();
      expect(service.confirmable()).toBe(false);
      await service.confirm();
      expect(facet.confirm).not.toHaveBeenCalled();
      expect(service.summary()?.fit).toBe('required-over');
    });

    it('an invalid budget is explained and neither updates the flow nor asks the Agent', async () => {
      const { service, facet } = setup();
      await service.startEnable();
      service.editBudget('lots');
      expect(service.budgetError()).toContain('number of GiB');
      expect(service.confirmable()).toBe(true); // the previous valid budget is still the one the preview was made for
      await service.refreshPreview();
      expect(facet.enable).toHaveBeenCalledTimes(1);
      service.editBudget('5000');
      expect(service.budgetError()).toContain('cannot be larger than 1 TiB');
    });

    it('cancelling leaves nothing downloaded; a failed start returns to the preview with a fixed sentence', async () => {
      const { service, facet } = setup();
      await service.startEnable();
      facet.confirm.mockRejectedValueOnce(new SaveSphereError('unreachable', 'The SaveSphere copy on this device did not answer.'));
      await service.confirm();
      expect(service.flow().step).toBe('preview');
      expect(service.error()).toBe('The SaveSphere copy on this device did not answer.');
      service.cancel();
      expect(service.flow().step).toBe('idle');
      expect(facet.confirm).toHaveBeenCalledTimes(1);
    });

    it('does not preview when the category could not be turned on', async () => {
      const { service, facet } = setup(undefined, false);
      await service.startEnable();
      expect(facet.enable).not.toHaveBeenCalled();
      expect(service.flow().step).toBe('idle');
      expect(service.error()).toContain('could not be turned on');
    });

    it('leaving the page drops an idle preview', async () => {
      const { service } = setup();
      await service.startEnable();
      service.leave();
      expect(service.flow().step).toBe('idle');
      expect(service.message()).toBe('');
    });
  });

  describe('running copy', () => {
    it('syncs now, applies a validated budget, and turns off keeping the copy', async () => {
      const { service, facet } = setup({});
      await service.syncNow();
      expect(facet.syncNow).toHaveBeenCalledTimes(1);
      await service.applyBudget('abc');
      expect(facet.setBudget).not.toHaveBeenCalled();
      await service.applyBudget('4');
      expect(facet.setBudget).toHaveBeenCalledWith(4 * GIB);
      expect(service.message()).toContain('Budget set to 4 GiB');
      await service.turnOff();
      expect(facet.disable).toHaveBeenCalledTimes(1);
      expect(service.message()).toContain('stays on this device');
      expect(facet.wipe).not.toHaveBeenCalled();
    });

    it('reports a failure with the fixed sentence and releases the busy state', async () => {
      const { service, facet } = setup({});
      facet.syncNow.mockRejectedValueOnce(new SaveSphereError('unreachable', 'No answer.'));
      await service.syncNow();
      expect(service.error()).toBe('No answer.');
      expect(service.acting()).toBeNull();
      facet.syncNow.mockRejectedValueOnce(new Error('raw agent text with a title'));
      await service.syncNow();
      expect(service.error()).toBe('Sync could not be started.');
    });
  });

  describe('delete local copy: two steps', () => {
    it('asking only opens the question; the delete runs on the second step', async () => {
      const { service, facet } = setup({});
      service.askWipe();
      expect(facet.wipe).not.toHaveBeenCalled();
      expect(service.flow().step).toBe('wipe-confirm');
      await service.confirmWipe();
      expect(facet.wipe).toHaveBeenCalledWith({});
      expect(service.flow().step).toBe('idle');
      expect(service.message()).toContain('Nothing on the Hub was changed');
    });

    it('cancelling the question deletes nothing', () => {
      const { service, facet } = setup({});
      service.askWipe();
      service.cancel();
      expect(service.flow().step).toBe('idle');
      expect(facet.wipe).not.toHaveBeenCalled();
    });

    it('unsent edits need a third explicit step that names them before they are discarded', async () => {
      const { service, facet } = setup({ save: { state: 'pending-upload', outstanding: 3, failed: 0, conflicts: 0 } });
      facet.wipe.mockResolvedValueOnce('kept');
      service.askWipe();
      expect(service.flow()).toEqual({ step: 'wipe-confirm', unsent: 3 });
      await service.confirmWipe();
      expect(facet.wipe).toHaveBeenLastCalledWith({});
      expect(service.flow()).toEqual({ step: 'wipe-discard-confirm', unsent: 3 });
      await service.confirmWipe();
      expect(facet.wipe).toHaveBeenLastCalledWith({ discardPending: true });
      expect(facet.wipe).toHaveBeenCalledTimes(2);
      expect(service.flow().step).toBe('idle');
    });

    it('a failed delete is reported and the question is not left waiting', async () => {
      const { service, facet } = setup({});
      facet.wipe.mockRejectedValueOnce(new SaveSphereError('unreachable', 'No answer.'));
      service.askWipe();
      await service.confirmWipe();
      expect(service.error()).toBe('No answer.');
      expect(service.flow().step).toBe('idle');
    });
  });
});
