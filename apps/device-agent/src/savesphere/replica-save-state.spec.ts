import { afterEach, describe, expect, it } from 'vitest';
import { SAVE_STATES, saveStateLabel } from '@dude-devtools/savesphere';
import { bytesOf, hubItem, makeReplica } from './replica-fixtures.js';
import { saveStateOf } from './replica-save-state.js';

const closers: Array<() => void> = [];
afterEach(() => { while (closers.length > 0) closers.pop()?.(); });

function setup() {
  const made = makeReplica();
  closers.push(made.close);
  made.replica.markEnabled();
  made.replica.markConfirmed();
  made.replica.applyFeedPage(
    { entries: [{ seq: 1, entityKind: 'item', entityId: 'n1', op: 'upsert', revision: 1 }], nextSeq: 1, headSeq: 1 },
    { items: [hubItem('n1')] },
  );
  return made.replica;
}

describe('the PD-164 vocabulary', () => {
  it('maps counts to exactly the closed states, failed first', () => {
    expect(saveStateOf({ pending: 0, inflight: 0, failed: 0 })).toBe('saved-to-hub');
    expect(saveStateOf({ pending: 2, inflight: 0, failed: 0 })).toBe('locally-saved');
    expect(saveStateOf({ pending: 2, inflight: 1, failed: 0 })).toBe('pending-upload');
    expect(saveStateOf({ pending: 2, inflight: 1, failed: 1 })).toBe('failed');
    for (const counts of [{ pending: 0, inflight: 0, failed: 0 }, { pending: 1, inflight: 0, failed: 0 }, { pending: 0, inflight: 1, failed: 0 }, { pending: 0, inflight: 0, failed: 1 }]) {
      expect(SAVE_STATES).toContain(saveStateOf(counts));
      expect(saveStateLabel(saveStateOf(counts))).toBeTruthy();
    }
  });
});

describe('save state read from the rows', () => {
  it('walks locally saved, pending upload, saved to Hub for a metadata edit', () => {
    const replica = setup();
    expect(replica.itemSaveStates(['n1'])).toEqual([{ itemId: 'n1', state: 'saved-to-hub', outstanding: 0, conflict: false, error: null }]);
    expect(replica.itemSaveStates()).toEqual([]);
    replica.editItem('n1', { title: 'Edited' });
    expect(replica.itemSaveStates(['n1'])[0]).toMatchObject({ state: 'locally-saved', outstanding: 1 });
    expect(replica.saveSummary()).toEqual({ state: 'locally-saved', outstanding: 1, failed: 0, conflicts: 0 });
    const claimed = replica.claimOps();
    expect(replica.itemSaveStates(['n1'])[0]).toMatchObject({ state: 'pending-upload' });
    expect(replica.saveSummary().state).toBe('pending-upload');
    replica.releaseOps(claimed.map((c) => c.opId));
    expect(replica.itemSaveStates(['n1'])[0].state).toBe('locally-saved');
    const again = replica.claimOps();
    replica.applyOpResults(again.map((c) => ({ opId: c.opId, status: 'applied' as const, appliedSeq: 2, outcome: { type: 'item.update' as const, status: 'applied' as const } })));
    expect(replica.itemSaveStates(['n1'])[0]).toMatchObject({ state: 'saved-to-hub', outstanding: 0 });
    expect(replica.saveSummary().state).toBe('saved-to-hub');
  });

  it('counts document updates with the metadata, and a parked update is failed with its reason', () => {
    const replica = setup();
    replica.appendLocalUpdate('n1', bytesOf(1), { opId: 'u1' });
    replica.appendLocalUpdate('n1', bytesOf(2), { opId: 'u2' });
    expect(replica.itemSaveStates(['n1'])[0]).toMatchObject({ state: 'locally-saved', outstanding: 2 });
    const claimed = replica.claimDocUpdates('n1');
    expect(replica.itemSaveStates(['n1'])[0].state).toBe('pending-upload');
    replica.failDocUpdates('n1', [claimed[0].opId], 'update-too-large');
    expect(replica.itemSaveStates(['n1'])[0]).toMatchObject({ state: 'failed', error: 'update-too-large' });
    expect(replica.saveSummary()).toMatchObject({ state: 'failed', failed: 1 });
  });

  it('a rejected operation is failed (with the Hub\'s message) until it is dismissed; a conflict record is flagged, not failed', () => {
    const replica = setup();
    replica.editItem('n1', { title: 'Refused' });
    const [rejected] = replica.claimOps();
    replica.applyOpResults([{ opId: rejected.opId, status: 'rejected', reason: 'invalid', message: 'The Hub said no.' }]);
    expect(replica.itemSaveStates(['n1'])[0]).toMatchObject({ state: 'failed', outstanding: 1, error: 'The Hub said no.' });
    expect(replica.itemSaveStates().map((r) => r.itemId)).toEqual(['n1']);
    replica.dismissOp(rejected.opId);
    expect(replica.itemSaveStates(['n1'])[0].state).toBe('saved-to-hub');

    replica.editItem('n1', { title: 'Conflicting' });
    const [conflicting] = replica.claimOps();
    replica.applyOpResults([{ opId: conflicting.opId, status: 'applied', appliedSeq: 3, outcome: { type: 'item.update', status: 'conflict-copied', conflictCopyId: 'copy-1' } }]);
    expect(replica.itemSaveStates(['n1'])[0]).toMatchObject({ state: 'saved-to-hub', conflict: true });
    expect(replica.saveSummary()).toMatchObject({ conflicts: 1 });
  });

  it('a refused create keeps its row failed until dismissed', () => {
    const replica = setup();
    const created = replica.createItem({ type: 'note', title: 'New' });
    expect(replica.itemSaveStates([created.id])[0].state).toBe('locally-saved');
    const [create] = replica.claimOps();
    replica.applyOpResults([{ opId: create.opId, status: 'rejected', reason: 'limit-exceeded', message: 'Too many.' }]);
    expect(replica.itemSaveStates([created.id])[0]).toMatchObject({ state: 'failed' });
  });

  it('answers many ids in chunks and an unknown id as settled', () => {
    const replica = setup();
    const ids = Array.from({ length: 450 }, (_, i) => `x${i}`);
    expect(replica.itemSaveStates(ids)).toHaveLength(450);
    expect(replica.itemSaveStates(ids).every((r) => r.state === 'saved-to-hub')).toBe(true);
  });
});
