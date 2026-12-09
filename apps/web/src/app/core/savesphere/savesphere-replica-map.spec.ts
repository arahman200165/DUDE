import { describe, expect, it } from 'vitest';
import { mapReplicaError } from './savesphere-replica-map';

describe('mapReplicaError', () => {
  // The Hub answers 409 `unavailable` on every replica route until its SaveSphere storage exists; the Agent reports it as `hub-unavailable`.
  it('says the Hub storage is not set up, with where to fix it, instead of the generic refusal', () => {
    const error = mapReplicaError({ code: 'hub-unavailable', message: 'ignored' });
    expect(error.kind).toBe('unavailable');
    expect(error.reason).toBe('hub-unavailable');
    expect(error.message).toContain("SaveSphere storage isn't set up");
    expect(error.message).toContain('Set up this Hub');
    expect(error.message).not.toContain('refused');
  });

  it('still reports an unmapped code as a refusal', () => {
    expect(mapReplicaError({ code: 'something-new' })).toMatchObject({ kind: 'rejected', message: 'The SaveSphere copy on this device refused the request.' });
  });
});
