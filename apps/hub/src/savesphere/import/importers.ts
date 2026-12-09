import { createImporterRegistry } from './importer-registry.js';
import type { ImporterPlugin } from './importer-types.js';

/**
 * The importers this Hub ships (32-SS3, PD-197). Milestone 912 builds the framework and registers NONE: the importers arrive as Milestones 914 (Evernote ENEX, Netscape bookmarks, folders and
 * Markdown), 915 (mbox and eml, WhatsApp), 916 (Instagram, TikTok), 917 (Samsung Notes PDF) and 918 (OneNote through Graph, Teams). Each appends its `ImporterPlugin` here, from its own directory
 * `savesphere/import/<source>/`, and nothing else in the framework changes. The DUDE-format import of 32-SS2 (`import-service.ts`) is NOT an importer of this list: it restores a library with its ids and
 * Yjs states and keeps its own routes.
 */
export const PRODUCTION_IMPORTERS: readonly ImporterPlugin[] = [];

/** The registry the Hub's staging routes and the production parse worker use. */
export const defaultImporterRegistry = createImporterRegistry(PRODUCTION_IMPORTERS);
