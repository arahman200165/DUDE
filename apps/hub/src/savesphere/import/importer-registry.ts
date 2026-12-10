import { SAVESPHERE_IMPORT_KIND_PATTERN } from '@dude-devtools/contracts/hub';
import type { ImporterPlugin } from './importer-types.js';

/**
 * The importer registry (32-SS3, Milestone 912, PD-197): the source kinds this Hub can import. A registry is a plain object built from a list (`createImporterRegistry`); production builds ONE from
 * `PRODUCTION_IMPORTERS` (`importers.ts`) for the Hub's staging routes and the same list for the parse worker, so the two processes agree without sharing memory. A spec builds its own with a
 * synthetic `test-source` importer.
 */
export interface ImporterRegistry {
  get(kind: string): ImporterPlugin | undefined;
  /** In registration order. */
  list(): readonly ImporterPlugin[];
}

const KIND = new RegExp(SAVESPHERE_IMPORT_KIND_PATTERN);

export function createImporterRegistry(plugins: readonly ImporterPlugin[] = []): ImporterRegistry {
  const byKind = new Map<string, ImporterPlugin>();
  for (const plugin of plugins) {
    if (!KIND.test(plugin.kind)) throw new Error('An importer kind is lower-case words and hyphens, 2 to 40 characters.');
    if (plugin.label.length === 0 || plugin.label.length > 60) throw new Error('An importer label is 1 to 60 characters.');
    if (plugin.accepts.length === 0) throw new Error('An importer accepts at least one input.');
    if (byKind.has(plugin.kind)) throw new Error('An importer kind is registered once.');
    byKind.set(plugin.kind, plugin);
  }
  return { get: (kind) => byKind.get(kind), list: () => [...byKind.values()] };
}
