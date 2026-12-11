export { uuidv7, isUuid, isUuidShaped } from './ids/uuidv7.js';
export {
  DEVICE_RECORD_SCHEMA_VERSION, DEVICE_PLATFORMS, defaultDisplayName, validateDisplayName, decodeDeviceRecord,
} from './device/device-record.model.js';
export type { EnrollmentState, DeviceEnrollment, DevicePlatform, DeviceCapabilities, DeviceRecord, DisplayNameResult } from './device/device-record.model.js';
export { decodeEnvironmentRecord } from './device/environment.model.js';
export type { EnvironmentRecord } from './device/environment.model.js';
export type { SettingStorage, SettingDefinition } from './settings/setting-definition.model.js';
export { SETTING_DEFINITIONS, findSettingDefinition } from './settings/core-setting-definitions.js';
export { WORK_DEVICE_NAMESPACE, WORK_DEVICE_KEY, WORK_DEVICE_SOURCE_ACCOUNT, isWorkDeviceOn, withWorkDeviceSource } from './settings/work-device.js';
export {
  INK_SETTINGS_NAMESPACE, INK_DRAW_WITH_FINGER_KEY, INK_DEFAULT_TOOL_KEY, INK_DEFAULT_COLOUR_KEY, INK_PEN_WIDTH_KEY, INK_HIGHLIGHTER_WIDTH_KEY, INK_HANDWRITING_CONSENT_KEY,
  INK_DEFAULT_TOOLS, INK_DEFAULT_TOOL, INK_DEFAULT_COLOUR, INK_DEFAULT_WIDTH_INDEX,
  isInkDrawWithFingerOn, decodeInkDefaultTool, decodeInkDefaultColour, decodeInkWidthIndex,
  INK_HANDWRITING_CONSENTS, INK_HANDWRITING_CONSENT_DEFAULT, decodeInkHandwritingConsent,
} from './settings/ink-settings.js';
export type { InkDefaultTool, InkWidthIndex, InkHandwritingConsent } from './settings/ink-settings.js';
export { resolveToolKeyScope } from './settings/scope-rules.js';
export { resolveKvScope, createManifestScopeLookup } from './settings/kv-scope.js';
export type { ManifestScopeLookup } from './settings/kv-scope.js';
export { isSyncableSettingKey } from './settings/syncable-key.js';
export { KV_ENTITY_BINDINGS, findKvEntityBinding, findKvBindingForEntity } from './settings/kv-entity-bindings.js';
export type { KvEntityBinding } from './settings/kv-entity-bindings.js';
export type { SyncableToolInfo } from './settings/syncable-key.js';
export type { ToolSettingScopeOverride } from './settings/scope-rules.js';
export * from './codecs/index.js';
export type {
  KvEntry, KvKey, KvWriteMeta, KeyValueRepository, CommitResult, EntityCollectionRepository,
  HistoryRecord, HistoryRetention, HistoryAddResult, HistoryRepository,
  NetworkRunRecord, NetworkRunRetention, NetworkRunAddResult, NetworkRunRepository,
  OutboxSummary, OutboxStatusReader, DeviceIdentity, DeviceIdentityPort,
} from './repositories/ports.js';
export { SECRET_PURPOSES, isSecretPurpose, isSecretRef, maskSecretHint } from './secrets/secret-ref.model.js';
export type { SecretRef, SecretRefRecord, SecretPurpose, SecretStatus } from './secrets/secret-ref.model.js';
export { kvSyncEntityOf, kvSyncEntityOfStored } from './web/kv-sync-entity.js';
export type { KvSyncEntity } from './web/kv-sync-entity.js';
export { wipeHubWebOrigin } from './web/origin-wipe.js';
export type { WipeHubWebOriginDeps, WipeIdb, WipeResult, WipeStorage } from './web/origin-wipe.js';
