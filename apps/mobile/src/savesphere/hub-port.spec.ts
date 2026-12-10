import { describe, expect, it } from 'vitest';
import type { HubClient } from '@dude-devtools/api-client';
import { createMobileReplicaHubPort } from './hub-port';

/** The port must hand the optional `docId` (PD-218, Milestone 967) to the typed api-client methods and leave it out for the note-body alias. */
describe('replica hub port document calls', () => {
  function setup() {
    const calls: Array<{ method: string; args: unknown[] }> = [];
    const api = new Proxy({}, { get: (_t, method: string) => async (...args: unknown[]) => { calls.push({ method, args }); return {}; } }) as unknown as HubClient;
    const port = createMobileReplicaHubPort({ withToken: (fn) => fn(api, 'tok') });
    return { calls, port };
  }

  it('passes no docId for the item-keyed note-body alias', async () => {
    const { calls, port } = setup();
    await port.getDoc('a');
    await port.pushDocUpdates('a', ['AQ==']);
    await port.pullDocUpdates('a', { afterSeq: 2, limit: 100 });
    expect(calls).toEqual([
      { method: 'saveSphereReplicaGetDoc', args: ['tok', 'a', undefined] },
      { method: 'saveSphereReplicaPushDocUpdates', args: ['tok', 'a', ['AQ=='], undefined] },
      { method: 'saveSphereReplicaPullDocUpdates', args: ['tok', 'a', { afterSeq: 2, limit: 100 }] },
    ]);
  });

  it('passes the doc id of a canvas or an annotation layer to all three calls', async () => {
    const { calls, port } = setup();
    const docId = `pdf-annotations:att1:${'b'.repeat(64)}`;
    await port.getDoc('a', docId);
    await port.pushDocUpdates('a', ['AQ=='], docId);
    await port.pullDocUpdates('a', { afterSeq: 0, limit: 50, docId });
    expect(calls).toEqual([
      { method: 'saveSphereReplicaGetDoc', args: ['tok', 'a', docId] },
      { method: 'saveSphereReplicaPushDocUpdates', args: ['tok', 'a', ['AQ=='], docId] },
      { method: 'saveSphereReplicaPullDocUpdates', args: ['tok', 'a', { afterSeq: 0, limit: 50, docId }] },
    ]);
  });
});
