import type { SaveSphereReplicaPreview } from '@dude-devtools/contracts/hub';
import type { SaveSphereLocalStatus } from '@dude-devtools/contracts';

export const GIB = 1024 ** 3;
export const MIB = 1024 ** 2;

export const replicaPreview = (over: Partial<SaveSphereReplicaPreview> = {}): SaveSphereReplicaPreview => ({
  platform: 'desktop', budgetBytes: 10 * GIB, defaultBudgetBytes: 10 * GIB, minBudgetBytes: 256 * MIB, maxBudgetBytes: 1024 * GIB, vaultExcluded: true,
  counts: { items: 120, notes: 100, files: 20, trashedItems: 5, collections: 8, tags: 12, links: 30, attachments: 20 },
  documentBytes: 5 * MIB, attachmentBytes: 2 * GIB, metadataBytesEstimate: MIB, requiredBytes: 6 * MIB, totalBytes: 2 * GIB + 6 * MIB, fits: true, allFits: true, overByBytes: 0,
  attachmentsFitCount: 20, attachmentsFitBytes: 2 * GIB, headSeq: 500, ...over,
});

export const replicaStatus = (over: Partial<SaveSphereLocalStatus> = {}): SaveSphereLocalStatus => ({
  phase: 'idle', categoryEnabled: true, enabled: true, confirmed: true, confirmedAt: '2026-12-06T09:00:00.000Z', budgetBytes: 10 * GIB, blockedBy: null, message: null,
  localCopy: { exists: true, bytes: 40 * MIB }, usage: { databaseBytes: 10 * MIB, blobBytes: 30 * MIB, usedBytes: 40 * MIB, budgetBytes: 10 * GIB, overBudget: false },
  counts: { items: 120, notes: 100, files: 20, trashed: 5 }, save: { state: 'saved-to-hub', outstanding: 0, failed: 0, conflicts: 0 },
  outbox: { ops: { pending: 0, inflight: 0, acked: 0, conflict: 0, rejected: 0 }, docUpdates: { pending: 0, inflight: 0, failed: 0 } },
  lastSyncedAt: '2026-12-06T09:55:00.000Z', feedSeq: 500, headSeq: 500, lastRun: null, ...over,
});
