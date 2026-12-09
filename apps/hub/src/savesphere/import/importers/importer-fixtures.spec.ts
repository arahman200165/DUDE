import { afterEach, describe, expect, it } from 'vitest';
import { PRODUCTION_IMPORTERS } from '../importers.js';
import { graphRig } from '../graph/graph-fixtures.js';
import { IMPORTER_FIXTURES, importerWorld } from './importer-fixtures.js';
import type { ImporterWorld } from './importer-fixtures.js';

/**
 * The importer spec kit's own check (32-SS3, Milestone 914): every fixture in `IMPORTER_FIXTURES` previews and commits on a real library exactly as its `expected` says, and names a registered importer. The
 * generic Track C suite (Milestone 922) loops over the same list; this spec only keeps the kit honest.
 */
const worlds: ImporterWorld[] = [];
afterEach(() => { for (const w of worlds.splice(0)) w.close(); });

describe('importer fixtures', () => {
  it('names only registered importers', () => {
    const kinds = PRODUCTION_IMPORTERS.map((p) => p.kind);
    for (const fixture of IMPORTER_FIXTURES) expect(kinds).toContain(fixture.kind);
  });

  it.each(IMPORTER_FIXTURES.filter((f) => f.graph === undefined).map((f) => [f.kind, f] as const))('%s: the preview and the commit match the expectation', async (_kind, fixture) => {
    const w = importerWorld();
    worlds.push(w);
    const id = await w.previewed(fixture.kind, fixture.build(), fixture.fileName);
    const run = w.run(id);
    const preview = w.service.preview(id);
    const { expected } = fixture;
    expect(run).toMatchObject({ state: 'previewed', staged: { items: expected.items, attachments: expected.attachments } });
    expect(preview.types).toEqual({ notes: expected.notes, bookmarks: expected.bookmarks, files: expected.files });
    expect(run.warnings.map((x) => x.code).sort()).toEqual(expected.warnings);
    await w.commit(id);
    expect(w.run(id).commit).toMatchObject({ created: expected.items, failed: 0 });
    const names = (w.fx.rows("SELECT name FROM collections WHERE name NOT LIKE 'Import:%' ORDER BY name") as Array<{ name: string }>).map((r) => r.name);
    expect(names).toEqual([...expected.collections].sort());
  });

  // A Graph fixture is run the way Milestone 922's loop must run it: fake Graph, link, create, list, fetch, parse, then the same checks.
  it.each(IMPORTER_FIXTURES.filter((f) => f.graph !== undefined).map((f) => [f.kind, f] as const))('%s (through Graph): the preview and the commit match the expectation', async (_kind, fixture) => {
    const rig = graphRig();
    try {
      fixture.graph!.populate(rig.fake);
      const connection = await rig.link(fixture.graph!.account);
      const id = await rig.runToPreview(connection, fixture.kind as 'onenote' | 'teams');
      const run = rig.run(id);
      const preview = rig.service.preview(id);
      const { expected } = fixture;
      expect(run).toMatchObject({ state: 'previewed', staged: { items: expected.items, attachments: expected.attachments } });
      expect(preview.types).toEqual({ notes: expected.notes, bookmarks: expected.bookmarks, files: expected.files });
      expect(run.warnings.map((x) => x.code).sort()).toEqual(expected.warnings);
      await rig.commitRun(id);
      expect(rig.run(id).commit).toMatchObject({ created: expected.items, failed: 0 });
      expect(rig.collectionNames().filter((n) => !n.startsWith('Import:'))).toEqual([...expected.collections].sort());
    } finally {
      rig.close();
    }
  });
});
