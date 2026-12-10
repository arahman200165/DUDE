import { ToolCategory } from "@dude-devtools/shared-types/shared/models/tool-category.model";
import { PersistencePolicy } from "@dude-devtools/shared-types/shared/models/persistence-policy.model";
import { ToolIOCapabilities } from "@dude-devtools/shared-types/shared/models/tool-io.model";
import { DataScope, DataSensitivity } from "../../data-scope.js";
import { ToolCapability } from "@dude-devtools/shared-types/shared/models/tool-capability.model";

export interface ToolPersistencePolicy {
  readonly input?: PersistencePolicy;
  readonly preferences?: PersistencePolicy;
}

export interface ToolExecutionPolicy {
  readonly worker?: 'none' | 'optional' | 'required';
}

export interface ToolNetworkPolicy {
  readonly required: boolean;
  readonly detail?: string;
}

/**
 * Backs the 'verified' confidence tier (DUDE_PRD.md §21 Phase 23 Item 1) — what was actually
 * tested, not a formal certification claim. `summary` is the compact, non-vague explanation
 * shown in the Verified Tool Badge (Phase 23 Item 14) and generated security doc (Item 13).
 */
export interface ToolVerificationMetadata {
  readonly vectors?: readonly string[];
  readonly crossChecked?: readonly string[];
  readonly propertyTested?: boolean;
  readonly summary?: string;
}

/**
 * High-Consequence Tool Matrix (DUDE_PRD.md §21 Phase 23 Item 7). `network-scanning` (Phase 27
 * Port Scanner and guided Diagnostic Bundle) and `remote-write` (HTTP methods that can change
 * server state) are in use. `filesystem-write` and `process-management` are in use; `registry`, `system-config` (Phase 31), and
 * `database-write` remain reserved so later native tools tag themselves against a stable,
 * already-reviewed vocabulary instead of inventing one per phase.
 */
export type ConsequenceClass =
  | 'crypto'
  | 'authentication'
  | 'code-execution'
  | 'filesystem-write'
  | 'process-management'
  | 'registry'
  | 'network-scanning'
  | 'database-write'
  | 'secret-management'
  | 'remote-write'
  /** Services, scheduled tasks, startup entries, Windows features, software uninstall, ACL changes (Phase 31). */
  | 'system-config';

/**
 * The tool's primary text input can be loaded straight from a text file (Universal File Input —
 * see `core/text-file-input/AGENTS.md`). One declaration drives three consumers generically:
 * Smart File Drop ranks the tool for these extensions and writes the dropped file's text into
 * `key` before navigating; Smart Paste text-format matches prefill the same key; and the shared
 * `app-open-text-file` button defaults its picker filter to `extensions`. Distinct from
 * `desktopOpen`, which also registers Windows file associations (one owner per extension) —
 * `fileInput` extensions may be shared by any number of tools.
 */
export interface ToolFileInput {
  /** The tool's own `PersistenceService.signal(...)` key for its primary text input. */
  readonly key: string;
  /** Lower-case, dot-prefixed (`'.md'`), matched against a dropped/opened file's name. */
  readonly extensions: readonly string[];
  /** Persistence policy `key` is declared with in the component — defaults to `'session'`. */
  readonly policy?: 'session' | 'user-choice';
}

/**
 * A preference the owning tool lets a saved workspace/template/project override (Settings
 * extension point — see `core/workspace/workspace-preference.ts`). `key` is one of the tool's own
 * `local`-policy `PersistenceService.signal(...)` keys holding a string; the Workspace settings
 * popover renders one input per declaration, generically, straight from the registry.
 */
export interface WorkspaceOverridablePreference {
  readonly key: string;
  readonly label: string;
  readonly type: 'text' | 'url';
}

/**
 * A tool-contributed Settings section, rendered under the Settings page's "Tools" group at
 * `/settings/tools/<toolId>` (`shell/settings/`). `load` resolves a standalone component, exactly
 * like `ToolDefinition.load`. `onboarding: true` also renders it in the first-run wizard.
 */
export interface ToolSettingsSection {
  readonly title: string;
  readonly keywords?: readonly string[];
  readonly desktopOnly?: boolean;
  readonly onboarding?: boolean;
  readonly workspaceOverridable?: readonly WorkspaceOverridablePreference[];
}

/**
 * Hand-written public page copy for a tool's prerendered SEO page (PD-209). It lives in a sibling file,
 * `packages/tool-registry/src/tools/<id>/<id>.seo.ts` (`export const seo: ToolSeoCopy = { ... }`), NOT in the manifest: the manifest is
 * bundled into the browser's initial chunk through `TOOL_METADATA`, and the copy is only needed at build time, so `index.ts` never imports a
 * `.seo.ts` file and `scripts/generate-seo.mjs` reads it instead. Every field is optional: a missing one is derived from the title,
 * description and io. Literal-only (read through the TypeScript AST), plain text, no markup. Bounds, checked by the generator:
 * `headline` at most 70 characters, `description` 50-160, `intro` at most 400, `steps` 2-6 items, `faq` at most 6 items.
 */
export interface ToolSeoCopy {
  /** The page's H1; defaults to the tool title. At most 70 characters. */
  readonly headline?: string;
  /** The meta description; 50-160 characters. Defaults to the manifest description, padded and trimmed. */
  readonly description?: string;
  /** A short paragraph under the H1; at most 400 characters. */
  readonly intro?: string;
  /** The how-to, 2-6 short imperative steps. */
  readonly steps?: readonly string[];
  /** Up to 6 question/answer pairs; they become FAQPage JSON-LD, so write real answers only. */
  readonly faq?: readonly { readonly q: string; readonly a: string }[];
}

export interface ToolMetadata {
  readonly id: string;
  /** Per-key override of the policy-based scope rule (key = persistence key within the tool's namespace). */
  readonly settingScopes?: Readonly<Record<string, { scope: DataScope; sensitivity?: DataSensitivity }>>;
  readonly title: string;
  readonly shortTitle?: string;
  readonly description: string;
  readonly category: ToolCategory;
  readonly keywords: readonly string[];
  readonly route: string;
  readonly icon?: string;
  readonly persistence?: ToolPersistencePolicy;
  readonly execution?: ToolExecutionPolicy;
  readonly network?: ToolNetworkPolicy;
  readonly io: ToolIOCapabilities;
  /** Desktop Explorer file/folder opening, interpreted generically by the platform bridge. */
  readonly desktopOpen?: { readonly extensions?: readonly string[]; readonly inputKey?: string; readonly directory?: boolean };
  /** Primary text input loadable from a file — see `ToolFileInput`. */
  readonly fileInput?: ToolFileInput;
  readonly status?: 'experimental' | 'stable' | 'verified';
  readonly verification?: ToolVerificationMetadata;
  readonly consequenceClass?: readonly ConsequenceClass[];
  /**
   * Web Capability Matrix (DUDE_PRD.md §21 Phase 26 Item 6; supersedes Phase 25's free-string
   * `desktopCapabilities`) — native platform capabilities and optional runtimes this tool uses, from
   * a closed vocabulary (see `ToolCapability`). Drives the capability badges, the generated matrix in
   * README/SECURITY.md, offline readiness, and pipeline gating. Distinct from `desktopOpen`, which is
   * about *file types this tool can open*, not general desktop-only capability.
   */
  readonly capabilities?: readonly ToolCapability[];
  /**
   * Listed as a jump-list shortcut of the installed PWA (Phase 26 Item 9), generated into
   * `manifest.webmanifest` by `scripts/generate-web-manifest.mjs` in ascending `order`. Browsers
   * show only a handful, so conformance caps opt-ins at 10. Reserve it for the most-used tools.
   */
  readonly pwaShortcut?: { readonly order: number };
  /** A Settings section this tool contributes — see `ToolSettingsSection`. */
  readonly settingsSection?: ToolSettingsSection;
}
