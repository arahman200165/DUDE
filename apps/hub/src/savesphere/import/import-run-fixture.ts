import { zipSync } from 'fflate';
import { createImporterRegistry } from './importer-registry.js';
import type { ImporterPlugin } from './importer-types.js';
import { runImportParse } from './import-parse-worker.js';
import type { ImportParsePayload } from './import-parse-worker.js';
import type { ImporterRegistry } from './importer-registry.js';
import type { WorkerRunner } from '../../workers/worker-pool.js';

/**
 * Spec support for the import framework (32-SS3, Milestone 912): the synthetic `test-source` importer (the real importers arrive in Milestones 914 to 918), a worker runner that runs the parse in
 * process, and a ZIP builder. Never imported by production code.
 *
 * `test-source` reads a ZIP: `<folders>/<name>.md` is a note (Markdown; a first line `tags: a, b` gives tags), `<name>.txt` a note read as plain text, `<name>.url` a bookmark (the body is the address),
 * `<name>.bin` a file item whose one attachment is the entry, and `<name>.att` an attachment of the note named by its first line `for: <note path>` is NOT supported (keep specs simple); an entry
 * named `skip-*` is reported as a warning.
 */
export const TEST_SOURCE_KIND = 'test-source';
const decoder = new TextDecoder();

export const testSourceImporter: ImporterPlugin = {
  kind: TEST_SOURCE_KIND,
  label: 'Test source',
  accepts: ['zip', 'file'],
  async parse(archive, ctx) {
    for await (const entry of archive.entries()) {
      const parts = entry.path.split('/');
      const file = parts.pop()!;
      const dot = file.lastIndexOf('.');
      const stem = dot < 0 ? file : file.slice(0, dot);
      const ext = dot < 0 ? '' : file.slice(dot + 1).toLowerCase();
      if (file.startsWith('skip-')) { ctx.warn({ code: 'entry-skipped', sourceId: entry.path }); await entry.bytes(); continue; }
      if (ext === 'md' || ext === 'txt') {
        let text = await entry.text();
        let tags: string[] = [];
        const first = /^tags: (.*)\n/.exec(text);
        if (first !== null) { tags = first[1]!.split(',').map((t) => t.trim()); text = text.slice(first[0].length); }
        await ctx.emit({ sourceId: entry.path, title: stem, body: { format: ext === 'md' ? 'markdown' : 'plain', text }, tags, collectionPath: parts, sourceMeta: { path: entry.path } });
      } else if (ext === 'url') {
        await ctx.emit({ sourceId: entry.path, type: 'bookmark', title: stem, url: (await entry.text()).trim(), collectionPath: parts });
      } else if (ext === 'bin') {
        await ctx.emit({ sourceId: entry.path, type: 'file', title: stem, attachments: [{ name: file, mediaType: 'application/octet-stream', data: entry.body() }], collectionPath: parts });
      } else {
        ctx.warn({ code: 'entry-skipped', sourceId: entry.path });
        for await (const chunk of entry.body()) void chunk;
      }
    }
    void decoder;
  },
};

export const testRegistry = (): ImporterRegistry => createImporterRegistry([testSourceImporter]);

/** A worker runner that runs the parse in this process (the real one starts a child process; the worker has its own specs). */
export function inProcessImportWorkers(registry: ImporterRegistry = testRegistry()): WorkerRunner {
  return {
    async run(request) {
      const data = await runImportParse(request.payload as ImportParsePayload, registry);
      return { summary: 'ok', data: { ...data } };
    },
    async shutdown() { /* nothing to stop */ },
  };
}

/** A ZIP of `files` (path to text or bytes). */
export function zipOf(files: Record<string, string | Uint8Array>): Uint8Array {
  const entries: Record<string, Uint8Array> = {};
  for (const [name, content] of Object.entries(files)) entries[name] = typeof content === 'string' ? new TextEncoder().encode(content) : content;
  return zipSync(entries, { level: 6 });
}
