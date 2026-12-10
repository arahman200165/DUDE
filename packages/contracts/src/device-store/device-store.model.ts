import type { PersistencePolicy } from '@dude-devtools/shared-types/shared/models/persistence-policy.model';

/** Renderer/main shapes for the device store. Structural on purpose: contracts does not depend on `@dude-devtools/persistence`. */

export type StoreStatus = 'ready' | 'degraded' | 'incompatible' | 'corrupt' | 'unavailable';

export interface DeviceStoreDevice {
  deviceId: string;
  environmentId: string;
  displayName: string;
  platform: string;
  appVersion: string;
  enrollmentState: string;
  /** Public enrollment details; present when `enrollmentState` is 'enrolled' or 'revoked'. */
  enrollment?: { environmentId: string; hubInstanceId: string; hubUrl: string; enrolledAt: string };
  clonedFrom?: string;
}

/** Everything the renderer needs before bootstrap. `device` is null when the store is not usable. */
export interface DeviceStoreBoot {
  status: StoreStatus;
  device: DeviceStoreDevice | null;
  kv: Array<{ namespace: string; key: string; value: unknown }>;
  records: Array<{ entityType: string; entityId: string; payload: unknown }>;
}

export interface StoreHealth {
  status: StoreStatus;
  schemaVersion: number;
  minReaderVersion: number;
  sizeBytes: number;
  outbox: { pending: number; maxRows: number; backpressure: boolean };
  /** ISO-8601. */
  lastBackup?: string;
  legacyImport: 'none' | 'done' | 'partial';
  message?: string;
}

export interface KvMutation {
  namespace: string;
  key: string;
  value?: unknown;
  remove?: boolean;
  policy: PersistencePolicy;
  /** Resolved by the renderer (settings definition, manifest override, policy rule); omitted means derive from policy. */
  scope?: KvScope;
}

export type KvScope = 'environment' | 'workspace' | 'device' | 'local-only';

export interface EntityCommit {
  entityType: string;
  entityId: string;
  op: 'upsert' | 'delete';
  payload?: unknown;
}

export type EntityCommitResult =
  | { ok: true; localRevision: number; outboxOpId?: string; backpressure?: boolean }
  | { ok: false; error: string };

export type ResetKind = 'clear-data' | 'reset-device';

/** Step one of the two-step reset (Destructive-Action Contract); `token` must be echoed to apply. */
export interface ResetPreview {
  kind: ResetKind;
  token: string;
  counts: Record<string, number>;
  /** ISO-8601. */
  expiresAt: string;
  keepsIdentity: boolean;
  wipesSecrets: boolean;
  /** True when a Hub enrollment exists on this device (clear-data keeps it; reset-device unenrolls). */
  enrolled?: boolean;
  /** Ops not yet on the Hub (held and quarantined included); the UI offers "Sync first" when `pendingOps > 0`. */
  unsent?: ResetUnsentOps;
  pendingOps?: number;
  /** Present only when the preview was requested with `deleteFromHub`; the Hub's confirmation stays inside the agent. */
  hub?: ResetHubClearPreview;
}

export interface ResetUnsentOps { pending: number; quarantined: number; stranded: number }
export interface ResetHubClearPreview { recordCount: number; deviceCount: number; /** ISO-8601. */ expiresAt: string }
/** `deleteFromHub` (clear-data on an enrolled device only) also clears this environment's synced records on the Hub; it needs an owner session. */
export interface ResetPreviewOptions { readonly deleteFromHub?: boolean }

export type ResetApplyError = 'invalid-token' | 'expired' | 'stale-preview' | 'forbidden' | 'unavailable' | 'failed';
/** Extra failures of a clear-data that also deletes from the Hub; nothing local was wiped. */
export type ResetHubError = 'owner-session-required' | 'not-enrolled' | 'hub-failed';
export type ResetApplyResult =
  | { readonly ok: true; readonly hubStillListsDevice?: boolean; readonly hubDeleted?: number }
  | { readonly ok: false; readonly error: ResetApplyError; /** Why a Hub step failed (the error is then `failed`). */ readonly hubError?: ResetHubError };

/** Step one of moving an unreadable store aside (recovery); nothing moves until `quarantineApply`. */
export interface QuarantinePreview {
  token: string;
  /** What will move into the quarantine folder (names and sizes only). */
  files: Array<{ name: string; sizeBytes: number }>;
  /** ISO-8601. */
  expiresAt: string;
}

export type QuarantinePreviewResult = ({ readonly ok: true } & QuarantinePreview) | { readonly ok: false; readonly error: ResetApplyError | 'not-needed' };
export type ResetPreviewResult = ({ readonly ok: true } & ResetPreview) | { readonly ok: false; readonly error: ResetApplyError; /** Why a Hub step failed (the error is then `failed`). */ readonly hubError?: ResetHubError };
