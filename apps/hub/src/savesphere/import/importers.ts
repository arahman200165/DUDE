import { createImporterRegistry } from './importer-registry.js';
import type { ImporterPlugin } from './importer-types.js';
import { bookmarksImporter } from './importers/bookmarks/bookmarks-importer.js';
import { enexImporter } from './importers/enex/enex-importer.js';
import { folderImporter } from './importers/folder/folder-importer.js';

/**
 * The importers this Hub ships (32-SS3, PD-197). Milestone 912 built the framework; Milestone 914 registers Evernote ENEX, browser bookmarks (Netscape HTML) and folders of files and Markdown (each in its own
 * directory under `importers/`); Milestones 915 (mbox and eml, WhatsApp), 916 (Instagram, TikTok), 917 (Samsung Notes PDF) and 918 (OneNote through Graph, Teams) append theirs. Registration order is the
 * order the screen lists them. The DUDE-format import of 32-SS2 (`import-service.ts`) is NOT an importer of this list: it restores a library with its ids and Yjs states and keeps its own routes.
 */
export const PRODUCTION_IMPORTERS: readonly ImporterPlugin[] = [enexImporter, bookmarksImporter, folderImporter];

/** The registry the Hub's staging routes and the production parse worker use. */
export const defaultImporterRegistry = createImporterRegistry(PRODUCTION_IMPORTERS);
