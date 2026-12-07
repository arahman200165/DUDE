import { Value } from 'typebox/value';
import { describe, expect, it } from 'vitest';
import { HUB_AUDIT_EVENTS } from './audit.js';
import {
  HUB_SAVESPHERE_INBOX_PATHS, SAVESPHERE_INBOX_BULK_MAX, SAVESPHERE_INBOX_LEAVE_ACTIONS, SAVESPHERE_INBOX_TABS, SAVESPHERE_INBOX_TRIAGE_ACTIONS, SaveSphereInboxBulkResponse,
  SaveSphereInboxBulkTriageRequest, SaveSphereInboxCount, SaveSphereInboxListQuery, SaveSphereInboxListResponse, SaveSphereInboxSnoozeRequest, SaveSphereInboxTriageRequest,
  SaveSphereInboxTriageResponse, saveSphereInboxItemTriagePath,
} from './savesphere-inbox.schema.js';
import { SAVESPHERE_FEED_ENTITY_KINDS, SaveSphereFeedEntry, SaveSphereItemPatch } from './savesphere-notes.schema.js';
import { SAVESPHERE_REPLICA_ENTITY_KINDS, SaveSphereReplicaEntitiesResponse } from './savesphere-replica.schema.js';

const ID = '0199abcd-ef01-7123-8abc-0123456789ab';
const T = '2026-12-07T00:00:00.000Z';
const item = {
  id: ID, type: 'note', title: 'T', pinned: false, archived: false, needsReview: false, trashedAt: null, purgeEligible: false, revision: 1, createdAt: T, updatedAt: T,
  collectionIds: [], tags: [], deletedEdit: false, conflictOf: null, createdByDevice: null, inboxAt: T, inboxReason: 'capture', snoozedUntil: null,
};
const bookmark = {
  itemId: ID, url: 'https://example.com', normalizedUrl: 'https://example.com/', finalUrl: null, siteName: null, description: null, iconSha256: null, imageSha256: null,
  fetchState: 'pending', fetchError: null, fetchedAt: null, archiveState: 'none', archiveError: null,
};

describe('SaveSphere inbox contract (Milestone 898)', () => {
  it('builds the paths under the SaveSphere prefix', () => {
    expect(HUB_SAVESPHERE_INBOX_PATHS).toEqual({
      list: '/api/v1/savesphere/inbox', count: '/api/v1/savesphere/inbox/count', triage: '/api/v1/savesphere/inbox/triage', snooze: '/api/v1/savesphere/inbox/snooze',
    });
    expect(saveSphereInboxItemTriagePath('a b')).toBe('/api/v1/savesphere/inbox/items/a%20b/triage');
  });

  it('keeps the five leaving actions first and the tabs closed', () => {
    expect(SAVESPHERE_INBOX_TRIAGE_ACTIONS.slice(0, 5)).toEqual([...SAVESPHERE_INBOX_LEAVE_ACTIONS]);
    expect([...SAVESPHERE_INBOX_TRIAGE_ACTIONS]).toEqual(['file', 'tag', 'archive', 'trash', 'done', 'snooze', 'unsnooze', 'return']);
    expect([...SAVESPHERE_INBOX_TABS]).toEqual(['all', 'needs-review', 'duplicates']);
  });

  it('validates the list query: strings on the wire, closed enums, no extras', () => {
    expect(Value.Check(SaveSphereInboxListQuery, { tab: 'duplicates', type: 'bookmark', channel: 'drop', from: T, to: T, snoozed: 'only', limit: '20', cursor: 'abc' })).toBe(true);
    expect(Value.Check(SaveSphereInboxListQuery, {})).toBe(true);
    for (const bad of [{ tab: 'mine' }, { type: 'secure-note' }, { channel: 'pigeon' }, { snoozed: 'maybe' }, { limit: '0' }, { limit: 5 }, { extra: '1' }]) {
      expect(Value.Check(SaveSphereInboxListQuery, bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it('validates the list, count and triage answers', () => {
    const entry = { item, channel: 'quick', seenAgainCount: 0, lastSeenAt: null, bookmark: null };
    expect(Value.Check(SaveSphereInboxListResponse, { entries: [entry, { ...entry, channel: null, bookmark }], nextCursor: null })).toBe(true);
    expect(Value.Check(SaveSphereInboxListResponse, { entries: [{ ...entry, channel: 'pigeon' }], nextCursor: null })).toBe(false);
    expect(Value.Check(SaveSphereInboxCount, { total: 1, needsReview: 0, duplicates: 0, snoozed: 2, nextWakeAt: T })).toBe(true);
    expect(Value.Check(SaveSphereInboxCount, { total: -1, needsReview: 0, duplicates: 0, snoozed: 0, nextWakeAt: null })).toBe(false);
    expect(Value.Check(SaveSphereInboxTriageResponse, { status: 'applied', item })).toBe(true);
    expect(Value.Check(SaveSphereInboxTriageResponse, { status: 'failed', item })).toBe(false);
    expect(Value.Check(SaveSphereInboxBulkResponse, {
      action: 'file', applied: 1, unchanged: 0, failed: 1, results: [{ itemId: ID, status: 'applied' }, { itemId: ID, status: 'failed', reason: 'not-found' }],
    })).toBe(true);
    expect(Value.Check(SaveSphereInboxBulkResponse, { action: 'file', applied: 0, unchanged: 0, failed: 1, results: [{ itemId: ID, status: 'failed', reason: 'because' }] })).toBe(false);
  });

  it('validates the triage requests', () => {
    expect(Value.Check(SaveSphereInboxTriageRequest, { action: 'file', collectionId: ID })).toBe(true);
    expect(Value.Check(SaveSphereInboxTriageRequest, { action: 'tag', tags: ['a'] })).toBe(true);
    expect(Value.Check(SaveSphereInboxTriageRequest, { action: 'snooze', until: T })).toBe(true);
    expect(Value.Check(SaveSphereInboxTriageRequest, { action: 'explode' })).toBe(false);
    expect(Value.Check(SaveSphereInboxTriageRequest, { action: 'tag', tags: [] })).toBe(false);
    expect(Value.Check(SaveSphereInboxTriageRequest, { action: 'done', itemIds: [ID] })).toBe(false);
    expect(Value.Check(SaveSphereInboxBulkTriageRequest, { itemIds: [ID], action: 'done' })).toBe(true);
    expect(Value.Check(SaveSphereInboxBulkTriageRequest, { itemIds: [], action: 'done' })).toBe(false);
    expect(Value.Check(SaveSphereInboxBulkTriageRequest, { itemIds: [ID, ID], action: 'done' })).toBe(false);
    expect(Value.Check(SaveSphereInboxBulkTriageRequest, { itemIds: Array.from({ length: SAVESPHERE_INBOX_BULK_MAX + 1 }, (_, i) => `i${i}`), action: 'done' })).toBe(false);
    expect(Value.Check(SaveSphereInboxSnoozeRequest, { itemIds: [ID], until: T })).toBe(true);
    expect(Value.Check(SaveSphereInboxSnoozeRequest, { itemIds: [ID], until: null })).toBe(true);
    expect(Value.Check(SaveSphereInboxSnoozeRequest, { itemIds: [ID] })).toBe(false);
  });

  it('declares the audit event', () => {
    expect(HUB_AUDIT_EVENTS).toContain('savesphere.inbox-triaged');
  });
});

describe('SaveSphere replica wire additions (Milestone 898)', () => {
  it('lets an item.update patch carry the inbox fields', () => {
    expect(Value.Check(SaveSphereItemPatch, { inboxAt: null })).toBe(true);
    expect(Value.Check(SaveSphereItemPatch, { inboxAt: T, inboxReason: 'needs-review', snoozedUntil: T })).toBe(true);
    expect(Value.Check(SaveSphereItemPatch, { snoozedUntil: null })).toBe(true);
    expect(Value.Check(SaveSphereItemPatch, { inboxReason: 'because' })).toBe(false);
    expect(Value.Check(SaveSphereItemPatch, { title: 'x' })).toBe(true);
  });

  it('adds the bookmark feed kind and entity kind, and an optional bookmarks answer', () => {
    expect(SAVESPHERE_FEED_ENTITY_KINDS).toContain('bookmark');
    expect(SAVESPHERE_REPLICA_ENTITY_KINDS).toContain('bookmark');
    expect(Value.Check(SaveSphereFeedEntry, { seq: 1, entityKind: 'bookmark', entityId: ID, op: 'upsert', revision: 2, at: T, deviceId: null })).toBe(true);
    const base = { items: [], collections: [], tags: [], links: [], attachments: [], missing: [] };
    expect(Value.Check(SaveSphereReplicaEntitiesResponse, base)).toBe(true); // an older answer still parses
    expect(Value.Check(SaveSphereReplicaEntitiesResponse, { ...base, bookmarks: [bookmark], missing: [{ kind: 'bookmark', id: ID }] })).toBe(true);
    expect(Value.Check(SaveSphereReplicaEntitiesResponse, { ...base, bookmarks: [{ ...bookmark, fetchState: 'later' }] })).toBe(false);
  });
});
