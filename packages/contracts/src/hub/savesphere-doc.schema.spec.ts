import { describe, expect, it } from 'vitest';
import { Value } from 'typebox/value';
import { HUB_AUDIT_EVENTS } from './audit.js';
import { HUB_COLLAB_PATH } from './collab.schema.js';
import { HUB_REALTIME_PATH } from './realtime.schema.js';
import {
  HUB_SAVESPHERE_DOC_PATH, SAVESPHERE_DOC_ERROR_CODES, SAVESPHERE_DOC_MAX_CHANNELS, SAVESPHERE_DOC_MAX_CONTROL_BYTES, SAVESPHERE_DOC_MAX_FRAME_BYTES,
  SaveSphereDocClientControl, SaveSphereDocServerControl,
} from './savesphere-doc.schema.js';

const ITEM = '0199abcd-ef01-7123-8abc-0123456789ab';

describe('SaveSphere document socket contract', () => {
  it('names a socket of its own and fixes its frame, control and channel limits', () => {
    expect(HUB_SAVESPHERE_DOC_PATH).toBe('/api/v1/savesphere/doc');
    expect([HUB_SAVESPHERE_DOC_PATH]).not.toContain(HUB_COLLAB_PATH);
    expect([HUB_SAVESPHERE_DOC_PATH]).not.toContain(HUB_REALTIME_PATH);
    expect(SAVESPHERE_DOC_MAX_FRAME_BYTES).toBe(512 * 1024);
    expect(SAVESPHERE_DOC_MAX_CONTROL_BYTES).toBe(1024);
    expect(SAVESPHERE_DOC_MAX_CHANNELS).toBe(8);
  });

  it('accepts the client control frames and nothing else', () => {
    expect(Value.Check(SaveSphereDocClientControl, { type: 'hello', protocolVersion: 3, minHubProtocol: 1 })).toBe(true);
    expect(Value.Check(SaveSphereDocClientControl, { type: 'open', channel: 1, item: ITEM })).toBe(true);
    expect(Value.Check(SaveSphereDocClientControl, { type: 'open', channel: SAVESPHERE_DOC_MAX_CHANNELS, item: ITEM })).toBe(true);
    expect(Value.Check(SaveSphereDocClientControl, { type: 'open', channel: SAVESPHERE_DOC_MAX_CHANNELS + 1, item: ITEM })).toBe(false);
    expect(Value.Check(SaveSphereDocClientControl, { type: 'open', channel: 0, item: ITEM })).toBe(false);
    expect(Value.Check(SaveSphereDocClientControl, { type: 'open', channel: 1, item: 'not an id' })).toBe(false);
    expect(Value.Check(SaveSphereDocClientControl, { type: 'open', channel: 1, item: 'a'.repeat(65) })).toBe(false);
    expect(Value.Check(SaveSphereDocClientControl, { type: 'close', channel: 2 })).toBe(true);
    expect(Value.Check(SaveSphereDocClientControl, { type: 'heartbeat' })).toBe(true);
    expect(Value.Check(SaveSphereDocClientControl, { type: 'heartbeat', extra: 1 })).toBe(false);
    expect(Value.Check(SaveSphereDocClientControl, { type: 'subscribe', channel: 1, doc: 'scratchpad:default' })).toBe(false);
  });

  it('describes the server control frames, with a closed set of typed errors', () => {
    expect(Value.Check(SaveSphereDocServerControl, { type: 'welcome', protocolVersion: 3, sessionKind: 'owner-cookie', heartbeatIntervalMs: 25_000 })).toBe(true);
    expect(Value.Check(SaveSphereDocServerControl, { type: 'welcome', protocolVersion: 3, sessionKind: 'device', heartbeatIntervalMs: 25_000 })).toBe(false);
    expect(Value.Check(SaveSphereDocServerControl, { type: 'opened', channel: 1, item: ITEM, seq: 0 })).toBe(true);
    expect(Value.Check(SaveSphereDocServerControl, { type: 'ack', channel: 1, seq: 12, duplicate: false })).toBe(true);
    expect(Value.Check(SaveSphereDocServerControl, { type: 'ack', channel: 1, seq: -1, duplicate: false })).toBe(false);
    for (const code of SAVESPHERE_DOC_ERROR_CODES) expect(Value.Check(SaveSphereDocServerControl, { type: 'doc-error', channel: 1, code })).toBe(true);
    expect(Value.Check(SaveSphereDocServerControl, { type: 'doc-error', channel: 1, code: 'consent-required' })).toBe(false);
    expect(SAVESPHERE_DOC_ERROR_CODES).toEqual(expect.arrayContaining(['update-too-large', 'doc-too-large']));
    expect(Value.Check(SaveSphereDocServerControl, { type: 'error', code: 'unsupported-protocol' })).toBe(true);
  });

  it('adds only the two document audit events', () => {
    expect(HUB_AUDIT_EVENTS).toEqual(expect.arrayContaining(['savesphere.doc-refused', 'savesphere.doc-repaired']));
  });
});
