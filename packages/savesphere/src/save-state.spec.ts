import { describe, expect, it } from 'vitest';
import { INITIAL_SAVE_STATUS, SAVE_STATES, isSettled, reduceSaveState, saveStateLabel, type SaveEvent, type SaveMode, type SaveStatus } from './save-state.js';

function run(mode: SaveMode, events: SaveEvent[], from: SaveStatus = INITIAL_SAVE_STATUS): SaveStatus {
  return events.reduce((status, event) => reduceSaveState(status, event, mode), from);
}

describe('save-state reducer', () => {
  it('uses the closed vocabulary with its owner-facing labels', () => {
    expect([...SAVE_STATES]).toEqual(['locally-saved', 'pending-upload', 'saved-to-hub', 'failed']);
    expect(SAVE_STATES.map(saveStateLabel)).toEqual(['locally saved', 'pending upload', 'saved to Hub', 'failed']);
  });

  it('walks a replica edit through locally saved, pending upload and saved to Hub', () => {
    const afterEdit = run('replica', [{ type: 'edit-committed' }]);
    expect(afterEdit).toEqual({ state: 'locally-saved', outstanding: 1 });
    const uploading = run('replica', [{ type: 'upload-started' }], afterEdit);
    expect(uploading.state).toBe('pending-upload');
    const done = run('replica', [{ type: 'upload-acked', covered: 1 }], uploading);
    expect(done).toEqual({ state: 'saved-to-hub', outstanding: 0 });
    expect(isSettled(done)).toBe(true);
  });

  it('omits locally saved on web', () => {
    const states: string[] = [];
    let status = INITIAL_SAVE_STATUS;
    for (const event of [{ type: 'edit-committed' }, { type: 'upload-started' }, { type: 'upload-acked', covered: 1 }] as SaveEvent[]) {
      status = reduceSaveState(status, event, 'web');
      states.push(status.state);
    }
    expect(states).toEqual(['pending-upload', 'pending-upload', 'saved-to-hub']);
    expect(states).not.toContain('locally-saved');
  });

  it('stays unsettled when an edit lands while an upload is in flight', () => {
    const status = run('replica', [{ type: 'edit-committed' }, { type: 'upload-started' }, { type: 'edit-committed' }, { type: 'upload-acked', covered: 1 }]);
    expect(status).toEqual({ state: 'locally-saved', outstanding: 1 });
    expect(run('web', [{ type: 'edit-committed' }, { type: 'edit-committed' }, { type: 'upload-acked', covered: 1 }]).state).toBe('pending-upload');
  });

  it('fails on an upload or local write error and leaves failure only through retry', () => {
    const failed = run('replica', [{ type: 'edit-committed' }, { type: 'upload-started' }, { type: 'upload-failed' }]);
    expect(failed).toEqual({ state: 'failed', outstanding: 1 });
    expect(run('replica', [{ type: 'edit-committed' }, { type: 'upload-started' }], failed).state).toBe('failed');
    expect(run('replica', [{ type: 'upload-acked', covered: 1 }], failed).state).toBe('failed');
    expect(run('replica', [{ type: 'retry' }], failed)).toEqual({ state: 'pending-upload', outstanding: 1 });
    expect(run('web', [{ type: 'local-write-failed' }]).state).toBe('failed');
    expect(run('replica', [{ type: 'retry' }], INITIAL_SAVE_STATUS)).toEqual(INITIAL_SAVE_STATUS);
  });

  it('ignores an upload start and over-acknowledgement with nothing outstanding', () => {
    expect(run('replica', [{ type: 'upload-started' }])).toEqual(INITIAL_SAVE_STATUS);
    expect(run('web', [{ type: 'upload-acked', covered: 5 }])).toEqual(INITIAL_SAVE_STATUS);
  });
});
