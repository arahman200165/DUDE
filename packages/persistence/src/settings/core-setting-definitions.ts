import type { SettingDefinition } from './setting-definition.model.js';

/** Core (non-tool) settings. Later milestones append entries; tool keys use manifest `settingScopes`. */
export const SETTING_DEFINITIONS: readonly SettingDefinition[] = [
  { key: 'settings:appearance', namespace: 'settings', name: 'appearance', scope: 'environment', sensitivity: 'non-sensitive', defaultValue: null, storage: 'kv', journal: true, owner: 'core', description: 'Theme, contrast, palette and density.' },
  { key: '__workspace__:reopenOnRestart', namespace: '__workspace__', name: 'reopenOnRestart', scope: 'environment', sensitivity: 'non-sensitive', defaultValue: false, storage: 'kv', journal: true, owner: 'core', description: 'Reopen the previous workspace tabs on restart.' },
  { key: '__device__:hubAuthority', namespace: '__device__', name: 'hubAuthority', scope: 'local-only', sensitivity: 'non-sensitive', defaultValue: null, storage: 'kv', journal: false, owner: 'core', description: 'Hub web only: the Hub instance id and highest authority epoch this browser has used (PD-071). Never synced; sign-out wipes it with the origin.' },
  { key: '__device__:presenceShareActivity', namespace: '__device__', name: 'presenceShareActivity', scope: 'local-only', sensitivity: 'non-sensitive', defaultValue: false, storage: 'kv', journal: false, owner: 'core', description: "Shares only the tool or shell destination this device is showing with its own Hub (PD-108). Off by default; held in Hub memory only, never synced or audited." },
  { key: '__device__:saveSphereReadCache', namespace: '__device__', name: 'saveSphereReadCache', scope: 'local-only', sensitivity: 'non-sensitive', defaultValue: false, storage: 'kv', journal: false, owner: 'core', description: "Hub web only: opts this browser in to the SaveSphere IndexedDB read cache of recent list rows (PD-172, an amendment of PD-053). Off by default, never synced; the cached rows themselves are wiped at sign-out, device reset, a 401 and when this is turned off." },
  { key: '__device__:workDevice', namespace: '__device__', name: 'workDevice', scope: 'device', sensitivity: 'non-sensitive', defaultValue: false, storage: 'kv', journal: false, owner: 'core', description: 'SaveSphere Work device (PD-193): this device labels its captures `work`, shows the employer-policy reminder before watched folders, the mirror or a Graph connection, and reports the mode in its sync state. Per device, never synced.' },
  { key: 'settings.ai:baseUrl', namespace: 'settings.ai', name: 'baseUrl', scope: 'device', sensitivity: 'non-sensitive', defaultValue: '', storage: 'kv', journal: false, owner: 'settings.ai', description: 'AI provider base URL.' },
  { key: 'settings.ai:model', namespace: 'settings.ai', name: 'model', scope: 'device', sensitivity: 'non-sensitive', defaultValue: '', storage: 'kv', journal: false, owner: 'settings.ai', description: 'AI model name.' },
  { key: 'settings.ai:apiKey', namespace: 'settings.ai', name: 'apiKey', scope: 'device', sensitivity: 'secret', defaultValue: null, storage: 'secret', journal: false, owner: 'settings.ai', description: 'AI provider API key; stored as a SecretRef.' },
];

export function findSettingDefinition(namespace: string, key: string): SettingDefinition | undefined {
  return SETTING_DEFINITIONS.find(d => d.namespace === namespace && d.name === key);
}
