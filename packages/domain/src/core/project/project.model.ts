import { hostCrypto } from "@dude-devtools/crypto/host";
import { PanelNode, PreferenceOverrides, withPreferenceOverrides } from "../workspace/workspace.model.js";

/**
 * A named, saved bundle of workspace layout + pinned pipelines (DUDE_PRD.md §21 Phase 25 Item 1) —
 * a *reference* bundle, never a copy. `panelTree`/`openTabs` are exactly `WorkspaceTemplate`'s shape
 * (tool ids and split ratios, zero tool content); `pinnedPipelineIds` are ids resolved through
 * `PipelineStoreService`, never a duplicated pipeline. See `AGENTS.md` in this directory for why
 * this deliberately stops short of a file-tree/working-directory concept.
 */
export interface Project {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly createdAt: string;
  readonly lastActivatedAt?: string;
  readonly panelTree: PanelNode | null;
  readonly openTabs: readonly string[];
  readonly pinnedPipelineIds: readonly string[];
  readonly preferenceOverrides?: PreferenceOverrides;
}

export const PROJECT_STORE_SCHEMA_VERSION = 1;

export interface ProjectStore {
  readonly schemaVersion: 1;
  readonly projects: readonly Project[];
}

export const EMPTY_PROJECT_STORE: ProjectStore = { schemaVersion: 1, projects: [] };

export function createProject(
  name: string,
  panelTree: PanelNode | null,
  openTabs: readonly string[],
  preferenceOverrides?: PreferenceOverrides,
): Project {
  return {
    id: hostCrypto().randomUUID(),
    name,
    createdAt: new Date().toISOString(),
    panelTree,
    openTabs,
    pinnedPipelineIds: [],
    ...withPreferenceOverrides(preferenceOverrides),
  };
}
