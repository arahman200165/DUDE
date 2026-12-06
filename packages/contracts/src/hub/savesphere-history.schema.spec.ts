import { Value } from 'typebox/value';
import { describe, expect, it } from 'vitest';
import { HUB_AUDIT_EVENTS } from './audit.js';
import {
  HUB_SAVESPHERE_HISTORY_SETTINGS_PATH, SAVESPHERE_HISTORY_COMPARE_REF_PATTERN, SAVESPHERE_HISTORY_VERSION_ID_PATTERN, SaveSphereHistoryCompareQuery, SaveSphereHistoryCompareResponse,
  SaveSphereHistoryParams, SaveSphereHistoryRestoreResponse, SaveSphereHistoryResponse, SaveSphereHistorySettings, SaveSphereHistorySettingsRequest,
  saveSphereItemHistoryComparePath, saveSphereItemHistoryPath, saveSphereItemVersionRestorePath,
} from './savesphere-history.schema.js';

const T = '2026-12-06T00:00:00.000Z';
const ID = '01JABCDEFGHJKMNPQRSTVWXYZ0';

describe('SaveSphere history contract', () => {
  it('builds the route paths, encoding the version id', () => {
    expect(saveSphereItemHistoryPath('a b')).toBe('/api/v1/savesphere/items/a%20b/history');
    expect(saveSphereItemHistoryComparePath('i')).toBe('/api/v1/savesphere/items/i/history/compare');
    expect(saveSphereItemVersionRestorePath('i', 'doc.v-1')).toBe('/api/v1/savesphere/items/i/history/doc.v-1/restore');
    expect(HUB_SAVESPHERE_HISTORY_SETTINGS_PATH).toBe('/api/v1/savesphere/settings/history');
  });

  it('accepts only doc. and meta. version ids, and current as a compare end', () => {
    const version = new RegExp(SAVESPHERE_HISTORY_VERSION_ID_PATTERN);
    const ref = new RegExp(SAVESPHERE_HISTORY_COMPARE_REF_PATTERN);
    for (const ok of ['doc.' + ID, 'meta.12']) expect(version.test(ok)).toBe(true);
    for (const bad of ['current', 'x.1', 'doc.', 'doc.a/b', '../doc.1']) expect(version.test(bad)).toBe(false);
    expect(ref.test('current')).toBe(true);
    expect(ref.test('currently')).toBe(false);
    expect(Value.Check(SaveSphereHistoryParams, { id: ID, versionId: 'doc.' + ID })).toBe(true);
    expect(Value.Check(SaveSphereHistoryCompareQuery, { from: 'meta.1', to: 'current' })).toBe(true);
    expect(Value.Check(SaveSphereHistoryCompareQuery, { from: 'meta.1' })).toBe(false);
  });

  it('describes the version list, the comparison and the restore answer', () => {
    const version = { id: 'doc.' + ID, source: 'document', kind: 'idle', createdAt: T, label: null, seq: 3, revision: null, bytes: 120 };
    expect(Value.Check(SaveSphereHistoryResponse, { itemId: ID, versions: [version, { ...version, id: 'meta.2', source: 'metadata', kind: 'metadata', seq: null, revision: 2, bytes: null }], nextCursor: null })).toBe(true);
    expect(Value.Check(SaveSphereHistoryResponse, { itemId: ID, versions: [{ ...version, kind: 'original' }], nextCursor: null })).toBe(false);
    const side = { id: 'current', source: 'document', kind: 'current', createdAt: null, label: null, text: 'a', truncated: false };
    expect(Value.Check(SaveSphereHistoryCompareResponse, { itemId: ID, from: side, to: side, lines: [{ op: 'same', text: 'a' }], added: 0, removed: 0, approximate: false })).toBe(true);
    expect(Value.Check(SaveSphereHistoryCompareResponse, { itemId: ID, from: side, to: side, lines: [{ op: 'move', text: 'a' }], added: 0, removed: 0, approximate: false })).toBe(false);
    expect(Value.Check(SaveSphereHistoryRestoreResponse, { itemId: ID, restoredVersionId: 'doc.' + ID, preRestoreVersionId: null, changed: false, seq: null })).toBe(true);
  });

  it('describes the settings with their floors, and the audit events exist', () => {
    const tiers = { keepAllDays: 90, dailyUntilDays: 365 };
    expect(Value.Check(SaveSphereHistorySettings, { tiers, defaults: tiers, limits: { keepAllDays: { min: 14, max: 3650 }, dailyUntilDays: { min: 90, max: 3650 }, minDailySpanDays: 30 }, updatedAt: null })).toBe(true);
    expect(Value.Check(SaveSphereHistorySettingsRequest, tiers)).toBe(true);
    expect(Value.Check(SaveSphereHistorySettingsRequest, { ...tiers, extra: 1 })).toBe(false);
    expect(Value.Check(SaveSphereHistorySettingsRequest, { keepAllDays: 1.5, dailyUntilDays: 365 })).toBe(false);
    for (const event of ['history-thinned', 'version-restored', 'settings-changed']) expect(HUB_AUDIT_EVENTS).toContain(`savesphere.${event}`);
  });
});
