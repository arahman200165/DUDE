import { describe, expect, it } from 'vitest';
import { describeSaveSphereError, mapSaveSphereError } from './savesphere-errors';
import { SaveSphereError } from './savesphere.port';

const hubError = (status: number, code: string, reason?: string, message = 'Hub words') => Object.assign(new Error(message), { name: 'HubApiError', status, code, reason });

describe('mapSaveSphereError', () => {
  it('maps Hub answers to what a screen can act on', () => {
    expect(mapSaveSphereError(hubError(401, 'unauthorized')).kind).toBe('unauthorized');
    expect(mapSaveSphereError(hubError(503, 'hub-transferred')).kind).toBe('transferred');
    expect(mapSaveSphereError(hubError(404, 'not-found', 'not-found')).kind).toBe('not-found');
    expect(mapSaveSphereError(hubError(409, 'conflict', 'stale-revision'))).toMatchObject({ kind: 'conflict', reason: 'stale-revision', status: 409 });
    expect(mapSaveSphereError(hubError(413, 'payload-too-large', 'update-too-large')).kind).toBe('too-large');
    expect(mapSaveSphereError(hubError(426, 'unsupported-protocol')).kind).toBe('incompatible');
    for (const status of [429, 500, 502, 503, 504]) expect(mapSaveSphereError(hubError(status, 'unavailable')).kind).toBe('unreachable');
  });

  it('shows the Hub sentence only for a plain refusal, never for the others', () => {
    expect(mapSaveSphereError(hubError(400, 'invalid-request', 'invalid', 'Title is too long')).message).toBe('Title is too long');
    expect(mapSaveSphereError(hubError(401, 'unauthorized', undefined, 'secret detail')).message).not.toContain('secret detail');
  });

  it('words the collection, tag and limit refusals with fixed sentences and keeps their kind and reason', () => {
    const cycle = mapSaveSphereError(hubError(409, 'conflict', 'cycle', 'Hub words about cycles'));
    expect(cycle).toMatchObject({ kind: 'conflict', reason: 'cycle' });
    expect(cycle.message).toContain('cannot be moved into itself');
    expect(cycle.message).not.toContain('Hub words');
    expect(mapSaveSphereError(hubError(400, 'bad-request', 'depth-exceeded')).message).toContain('limit of 8 levels');
    expect(mapSaveSphereError(hubError(409, 'conflict', 'tag-exists')).message).toContain('Merge the two tags');
    expect(mapSaveSphereError(hubError(400, 'bad-request', 'limit-exceeded')).message).toContain('limit');
    // An unknown reason on a stale edit keeps the generic conflict sentence.
    expect(mapSaveSphereError(hubError(409, 'conflict', 'stale-revision')).message).toContain('changed somewhere else');
  });

  it('treats a protocol error by its status and any other failure as an unreachable Hub', () => {
    expect(mapSaveSphereError(Object.assign(new Error('x'), { name: 'HubProtocolError', status: 200 })).kind).toBe('incompatible');
    expect(mapSaveSphereError(Object.assign(new Error('x'), { name: 'HubProtocolError', status: 504 })).kind).toBe('unreachable');
    expect(mapSaveSphereError(new TypeError('Failed to fetch')).kind).toBe('unreachable');
    expect(mapSaveSphereError(undefined).kind).toBe('unreachable');
  });

  it('passes a SaveSphereError through and describes any value as a sentence', () => {
    const own = new SaveSphereError('unavailable', 'nope');
    expect(mapSaveSphereError(own)).toBe(own);
    expect(describeSaveSphereError(new TypeError('Failed to fetch'))).toContain('could not be reached');
  });
});
