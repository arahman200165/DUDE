import { describe, expect, it } from 'vitest';
import { Value } from 'typebox/value';
import {
  SAVESPHERE_DOC_BATCH_BASE64_MAX, SAVESPHERE_DOC_BATCH_CEILING_BYTES, SAVESPHERE_DOC_BATCH_MAX_UPDATES, SAVESPHERE_DOC_PUSH_BODY_LIMIT, SAVESPHERE_DOC_STATE_CEILING_BYTES,
  SAVESPHERE_DOC_UPDATE_CEILING_BYTES, SaveSphereDocPullQuery, SaveSphereDocPullResponse, SaveSphereDocPushRequest, SaveSphereDocPushResponse, SaveSphereDocStateResponse,
  savesphereItemDocPath, savesphereItemDocUpdatesPath,
} from './savesphere-doc-http.schema.js';

describe('SaveSphere document HTTP contracts', () => {
  it('fixes the PD-158 and PD-161 ceilings and lets an oversized update reach the typed 413', () => {
    expect(SAVESPHERE_DOC_UPDATE_CEILING_BYTES).toBe(256 * 1024);
    expect(SAVESPHERE_DOC_BATCH_CEILING_BYTES).toBe(512 * 1024);
    expect(SAVESPHERE_DOC_STATE_CEILING_BYTES).toBe(4 * 1024 * 1024);
    expect(SAVESPHERE_DOC_BATCH_BASE64_MAX).toBe(699_052);
    // a 300 KiB update (over its ceiling) and a batch of three 200 KiB ones (over the batch ceiling) both pass the schema, so the store answers them
    const base64Of = (bytes: number): string => 'A'.repeat(Math.ceil(bytes / 3) * 4);
    expect(Value.Check(SaveSphereDocPushRequest, { updates: [{ update: base64Of(300 * 1024) }] })).toBe(true);
    expect(Value.Check(SaveSphereDocPushRequest, { updates: [1, 2, 3].map(() => ({ update: base64Of(200 * 1024) })) })).toBe(true);
    expect(Value.Check(SaveSphereDocPushRequest, { updates: [{ update: 'A'.repeat(SAVESPHERE_DOC_BATCH_BASE64_MAX + 4) }] })).toBe(false);
    expect(SAVESPHERE_DOC_PUSH_BODY_LIMIT).toBeGreaterThan(SAVESPHERE_DOC_BATCH_BASE64_MAX);
  });

  it('builds the document paths from the item id', () => {
    expect(savesphereItemDocPath('a b')).toBe('/api/v1/savesphere/items/a%20b/doc');
    expect(savesphereItemDocUpdatesPath('x')).toBe('/api/v1/savesphere/items/x/doc/updates');
  });

  it('validates a push strictly: base64 only, at least one update and a bounded batch, derived data optional', () => {
    expect(Value.Check(SaveSphereDocPushRequest, { updates: [{ update: 'AAAA' }] })).toBe(true);
    expect(Value.Check(SaveSphereDocPushRequest, { updates: [{ update: 'AAAA', passages: [{}], links: [] }] })).toBe(true);
    for (const bad of [{ updates: [] }, {}, { updates: [{ update: 'not base64!' }] }, { updates: [{ update: 'AAAA', extra: 1 }] }, { updates: Array.from({ length: SAVESPHERE_DOC_BATCH_MAX_UPDATES + 1 }, () => ({ update: 'AAAA' })) }]) {
      expect(Value.Check(SaveSphereDocPushRequest, bad)).toBe(false);
    }
  });

  it('describes the snapshot, the push result and a pulled page', () => {
    expect(Value.Check(SaveSphereDocStateResponse, { itemId: 'i', state: 'AAAA', seq: 0, bytes: 3 })).toBe(true);
    expect(Value.Check(SaveSphereDocStateResponse, { itemId: 'i', state: 'AAAA', seq: -1, bytes: 3 })).toBe(false);
    expect(Value.Check(SaveSphereDocPushResponse, { results: [{ seq: 1, duplicate: false }, { seq: 1, duplicate: true }], lastSeq: 1 })).toBe(true);
    const update = { seq: 1, update: 'AAAA', origin: 'client', deviceId: null, at: '2026-10-31T00:00:00.000Z' };
    expect(Value.Check(SaveSphereDocPullResponse, { updates: [update], lastSeq: 1, hasMore: false })).toBe(true);
    expect(Value.Check(SaveSphereDocPullResponse, { updates: [{ ...update, origin: 'server' }], lastSeq: 1, hasMore: false })).toBe(false);
    expect(Value.Check(SaveSphereDocPullResponse, { updates: [{ ...update, seq: 0 }], lastSeq: 1, hasMore: false })).toBe(false);
    expect(Value.Check(SaveSphereDocPullQuery, { afterSeq: '0', limit: '100' })).toBe(true);
    expect(Value.Check(SaveSphereDocPullQuery, { afterSeq: '-1' })).toBe(false);
  });
});
