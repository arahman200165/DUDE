import { describe, expect, it } from 'vitest';
import { INITIAL_SAVE_STATUS, reduceSaveState } from '@dude-devtools/savesphere/save-state';
import { saveStateView } from './savesphere-save-view';

describe('saveStateView (web mode, PD-164)', () => {
  it('goes saved to Hub, pending upload, failed, with the closed labels and no locally saved', () => {
    const settled = saveStateView(INITIAL_SAVE_STATUS);
    expect(settled).toMatchObject({ label: 'saved to Hub', tone: 'ok', outstanding: 0 });

    const edited = reduceSaveState(INITIAL_SAVE_STATUS, { type: 'edit-committed' }, 'web');
    expect(saveStateView(edited)).toMatchObject({ label: 'pending upload', tone: 'busy', outstanding: 1, announcement: 'Save state: pending upload' });

    const failed = reduceSaveState(edited, { type: 'upload-failed' }, 'web');
    expect(saveStateView(failed)).toMatchObject({ label: 'failed', tone: 'error' });

    const acked = reduceSaveState(reduceSaveState(edited, { type: 'upload-started' }, 'web'), { type: 'upload-acked', covered: 1 }, 'web');
    expect(saveStateView(acked).label).toBe('saved to Hub');
  });
});
