import { afterEach, describe, expect, it } from 'vitest';
import { Value } from 'typebox/value';
import { noteStateToMarkdown } from '@dude-devtools/savesphere-doc';
import { SaveSphereImportReport } from '@dude-devtools/contracts/hub';
import { PRODUCTION_IMPORTERS } from './importers.js';
import { importerWorld } from './importers/importer-fixtures.js';
import { IMPORTER_FIXTURES, OVERSIZE_SOURCES, captureOutput, count, importedItems, openSuiteRig, replicaCounts, secretsOfStaged } from './import-suite-kit.js';
import type { ImporterFixture } from './importers/importer-fixtures.js';
import type { SuiteRig } from './import-suite-kit.js';

/**
 * The Track C importer suite (32-SS3, Milestone 922, PD-200, PD-201): every registered importer, through the REAL pipeline (stage, parse, preview, commit, report) on a real `savesphere.db`, from ONE list of
 * fixtures (`IMPORTER_FIXTURES`; a Graph kind runs through `graphRig`). Adding an importer without a fixture fails the completeness test; adding a fixture runs every scenario for it.
 *
 * Proves, per importer: the preview (counts, a sample, warnings); that staging is invisible to search, sync (feed and replica), export (the tables) and the library until the commit; that items land in the
 * run's "Import: <source> <date>" collection with the source tag and none reaches the inbox but the single `import-report` entry; the report is counts only and matches its contract; an idempotent re-run (nothing new,
 * unchanged skipped); a changed re-run (new versions of the same items, never duplicates); cancel before and in the middle of a commit; a crash between batches and its resume (each item exactly once); the PD-204
 * size rule where a source can be made oversize; and that no title, address, name or content of the archive reaches an audit row, the outbox, a queued job, a log or an error text.
 */
const open: SuiteRig[] = [];
const rig = (fixture: ImporterFixture, options?: Parameters<typeof openSuiteRig>[1]): SuiteRig => { const r = openSuiteRig(fixture, options); open.push(r); return r; };
afterEach(() => { for (const r of open.splice(0)) r.close(); });

const TIMEOUT = 60_000;
const textOf = (r: SuiteRig, itemId: string): string => noteStateToMarkdown(r.fx.docs.getState(itemId).state);
const fixtures = IMPORTER_FIXTURES.map((f) => [f.kind, f] as const);

describe('the registry is covered', () => {
  it('has a fixture for EVERY registered importer, and registers every fixture', () => {
    const registered = PRODUCTION_IMPORTERS.map((p) => p.kind).sort();
    const fixtured = IMPORTER_FIXTURES.map((f) => f.kind).sort();
    expect(fixtured).toEqual(registered);
    expect(new Set(registered).size).toBe(registered.length);
  });

  it('gives a source that is never uploaded (Graph) a Graph fixture, and every other a build() whose file name the importer accepts', () => {
    for (const plugin of PRODUCTION_IMPORTERS) {
      const fixture = IMPORTER_FIXTURES.find((f) => f.kind === plugin.kind)!;
      expect(plugin.uploadable === false, plugin.kind).toBe(fixture.graph !== undefined);
      expect(fixture.build().byteLength, plugin.kind).toBeGreaterThan(0);
      expect(fixture.expected.items, plugin.kind).toBeGreaterThan(0);
    }
  });
});

describe.each(fixtures)('%s through the real pipeline', (_kind, fixture) => {
  it('stages, previews with counts, a sample and warnings, and writes nothing to the library, search, sync or export before the commit', async () => {
    const r = rig(fixture);
    const feedBefore = count(r.fx, 'change_feed');
    const replicaBefore = replicaCounts(r.fx);
    const id = await r.previewed();
    const run = r.run(id);
    const preview = r.service.preview(id);
    const { expected } = fixture;
    expect(run).toMatchObject({ state: 'previewed', error: null, staged: { items: expected.items, attachments: expected.attachments } });
    expect(preview.types).toEqual({ notes: expected.notes, bookmarks: expected.bookmarks, files: expected.files });
    expect(preview.plan).toEqual({ create: expected.items, newVersion: 0, unchanged: 0 });
    expect(run.warnings.map((w) => w.code).sort()).toEqual(expected.warnings);
    expect(preview.sample.length).toBeGreaterThan(0);
    expect(preview.sample.every((s) => s.title.length > 0 && s.title.length <= 300)).toBe(true);
    expect(preview.digest).toMatch(/^[0-9a-f]{64}$/);

    // Nothing is in the library, the feed, the replica or the search index: the staging tables are in none of them.
    expect(count(r.fx, 'import_staged_items', `run_id = '${id}'`)).toBe(expected.items);
    for (const table of ['items', 'attachments', 'bookmarks', 'item_tags']) expect(count(r.fx, table), table).toBe(0);
    expect(r.fx.rows("SELECT id FROM collections WHERE name LIKE 'Import:%'")).toEqual([]);
    expect(count(r.fx, 'change_feed')).toBe(feedBefore);
    expect(replicaCounts(r.fx)).toEqual(replicaBefore);
    for (const secret of secretsOfStaged(r.fx, id, fixture)) {
      const word = secret.split(/\s+/).filter((w) => /^[\p{L}\p{N}]{4,}$/u.test(w))[0];
      if (word !== undefined) expect(r.fx.search.search({ q: word }).results, `searchable before commit: ${word}`).toEqual([]);
    }
  }, TIMEOUT);

  it('commits into the "Import: <source> <date>" collection with the source tag, keeps the inbox for the one report entry, and reports counts only', async () => {
    const r = rig(fixture);
    const id = await r.previewed();
    const secrets = secretsOfStaged(r.fx, id, fixture);
    await r.commit(id);
    const run = r.run(id);
    const { expected } = fixture;
    expect(run).toMatchObject({ state: 'committed', error: null, commit: { created: expected.items, failed: 0, versioned: 0, unchanged: 0 } });
    const label = PRODUCTION_IMPORTERS.find((p) => p.kind === fixture.kind)!.label;
    const root = r.fx.rows('SELECT id, name FROM collections WHERE id = ?', run.collectionId!)[0] as { id: string; name: string };
    expect(root.name).toMatch(new RegExp(`^Import: ${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\d{4}-\\d{2}-\\d{2}$`));

    const items = importedItems(r.fx);
    expect(items).toHaveLength(expected.items);
    expect({ notes: items.filter((i) => i.type === 'note').length, bookmarks: items.filter((i) => i.type === 'bookmark').length, files: items.filter((i) => i.type === 'file').length }).toEqual({ notes: expected.notes, bookmarks: expected.bookmarks, files: expected.files });
    const reachable = (collectionId: string): boolean => {
      for (let current: string | null = collectionId, depth = 0; current !== null && depth < 25; depth += 1) {
        if (current === root.id) return true;
        current = (r.fx.rows('SELECT parent_id FROM collections WHERE id = ?', current)[0] as { parent_id: string | null } | undefined)?.parent_id ?? null;
      }
      return false;
    };
    for (const item of items) {
      expect(r.fx.tags.forItem(item.id), item.title).toContain(`imported:${fixture.kind}`);
      expect(item.inbox_at, `${item.title} is not in the inbox`).toBeNull();
      expect(item.trashed_at).toBeNull();
      const members = r.fx.rows('SELECT collection_id FROM collection_members WHERE item_id = ?', item.id) as Array<{ collection_id: string }>;
      expect(members.length, `${item.title} is in a collection`).toBeGreaterThan(0);
      expect(members.every((m) => reachable(m.collection_id)), `${item.title} is under the run collection`).toBe(true);
    }
    // The nested collections are the expected ones, under the run's.
    const names = (r.fx.rows("SELECT name FROM collections WHERE name NOT LIKE 'Import:%' ORDER BY name") as Array<{ name: string }>).map((c) => c.name);
    expect(names).toEqual([...expected.collections].sort());

    // The inbox holds the ONE report entry.
    const inbox = r.fx.rows("SELECT id, inbox_reason, title FROM items WHERE inbox_at IS NOT NULL") as Array<{ id: string; inbox_reason: string; title: string }>;
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({ id: run.reportItemId, inbox_reason: 'import-report' });

    // Searchable only now: a word of the first note's title finds it.
    const note = items.find((i) => i.type === 'note');
    if (note !== undefined) {
      const word = note.title.split(/\s+/).find((w) => /^[\p{L}\p{N}]{4,}$/u.test(w));
      if (word !== undefined) expect(r.fx.search.search({ q: word }).results.map((x) => x.item.id)).toContain(note.id);
    }

    // The report: counts only (the contract has no content field), and a report note made of the closed sentences.
    const report = r.service.report(id);
    expect(Value.Check(SaveSphereImportReport, report)).toBe(true);
    expect(report.counts).toMatchObject({ staged: expected.items, created: expected.items, failed: 0, attachments: expected.attachments });
    expect(report.tooLarge).toEqual([]);
    expect(report.failed).toEqual([]);
    const reportText = textOf(r, run.reportItemId!);
    for (const secret of secrets) expect(reportText, `report note: ${secret}`).not.toContain(secret);
    expect(reportText).toContain(`Created ${expected.items}.`);
    expect(count(r.fx, 'import_staged_items')).toBe(0);
  }, TIMEOUT);

  it('re-imports the same source as a no-op: nothing new, everything unchanged, no item replaced', async () => {
    const r = rig(fixture);
    const first = await r.previewed();
    await r.commit(first);
    const before = importedItems(r.fx).map((i) => i.id).sort();
    const sources = count(r.fx, 'import_sources');
    const second = await r.previewed();
    const run = r.run(second);
    if (run.staged.items === 0) {
      // A Graph source fetches nothing that did not change: there is nothing to stage, and the run still commits (empty).
      expect(fixture.graph).toBeDefined();
    } else {
      expect(r.service.preview(second).plan).toEqual({ create: 0, newVersion: 0, unchanged: fixture.expected.items });
    }
    await r.commit(second);
    expect(r.run(second).commit).toMatchObject({ created: 0, versioned: 0, failed: 0 });
    expect(importedItems(r.fx).map((i) => i.id).sort()).toEqual(before);
    expect(count(r.fx, 'import_sources')).toBe(sources);
  }, TIMEOUT);

  it('re-imports an edited source as new versions of the same items, never as duplicates', async () => {
    const r = rig(fixture);
    const first = await r.previewed();
    await r.commit(first);
    const before = importedItems(r.fx);
    const feed = count(r.fx, 'change_feed');
    const second = await r.previewed(true);
    await r.commit(second);
    const commit = r.run(second).commit;
    expect(commit.failed).toBe(0);
    // The edit changed something: either a note got a new version, or (a source with no "new version", such as a PDF file) a new item came in.
    expect(commit.created + commit.versioned).toBeGreaterThan(0);
    const after = importedItems(r.fx);
    expect(after.length).toBe(before.length + commit.created);
    const afterIds = new Set(after.map((i) => i.id));
    for (const item of before) expect(afterIds.has(item.id), `${item.title} kept its identity`).toBe(true);
    // Every source id has exactly one item.
    expect(count(r.fx, 'import_sources')).toBe(after.length);
    if (commit.versioned > 0) expect(count(r.fx, 'change_feed')).toBeGreaterThan(feed);
  }, TIMEOUT);

  it('cancels a previewed run leaving nothing, and a commit cancelled at a batch boundary leaves whole items only, no report and no inbox entry', async () => {
    const plain = rig(fixture);
    const id = await plain.previewed();
    plain.service.cancel(id, { kind: 'owner', id: 'owner-1' });
    expect(plain.run(id)).toMatchObject({ state: 'cancelled' });
    expect(count(plain.fx, 'items')).toBe(0);
    expect(count(plain.fx, 'import_staged_items')).toBe(0);
    expect(plain.fx.rows("SELECT 1 AS x FROM blob_refs WHERE owner_kind LIKE 'import-%'")).toEqual([]);

    let cancel: (runId: string) => void = () => undefined;
    const mid = rig(fixture, { batchMax: 1, hooks: { afterBatch: (runId, batch) => { if (batch === 1) cancel(runId); } } });
    cancel = (runId) => { mid.service.cancel(runId, { kind: 'owner', id: 'owner-1' }); };
    const run = await mid.previewed();
    await mid.commit(run);
    expect(mid.run(run).state).toBe('cancelled');
    const written = importedItems(mid.fx);
    expect(written.length).toBeGreaterThanOrEqual(1);
    expect(written.length).toBeLessThan(fixture.expected.items);
    for (const item of written.filter((i) => i.type === 'note')) expect(mid.fx.docs.getState(item.id)).toBeDefined();
    expect(count(mid.fx, 'import_staged_items')).toBe(0);
    expect(mid.fx.rows('SELECT 1 AS x FROM items WHERE inbox_at IS NOT NULL')).toEqual([]);
    expect(mid.run(run).reportItemId).toBeNull();
  }, TIMEOUT);

  it('resumes after a crash between batches and commits every item exactly once', async () => {
    let crash = true;
    const r = rig(fixture, { batchMax: 1, hooks: { afterBatch: (_id, batch) => { if (crash && batch === 2) { crash = false; throw new Error('the process stopped'); } } } });
    const id = await r.previewed();
    await expect(r.commit(id)).rejects.toThrow('the process stopped');
    expect(r.run(id).state).toBe('committing');
    expect(importedItems(r.fx).length).toBeLessThan(fixture.expected.items);
    await r.resume(id);
    expect(r.run(id)).toMatchObject({ state: 'committed', commit: { created: fixture.expected.items, failed: 0 } });
    const items = importedItems(r.fx);
    expect(items).toHaveLength(fixture.expected.items);
    expect(new Set(items.map((i) => i.id)).size).toBe(items.length);
    expect(count(r.fx, 'import_sources')).toBe(fixture.expected.items);
    expect(r.fx.rows("SELECT id FROM items WHERE inbox_reason = 'import-report'")).toHaveLength(1);
    expect(r.fx.rows("SELECT id FROM collections WHERE name LIKE 'Import:%'")).toHaveLength(1);
  }, TIMEOUT);

  it('keeps every title, address, name and word of the archive out of the audit rows, the outbox, the queued jobs, the logs and the error texts', async () => {
    const output = captureOutput();
    const thrown: string[] = [];
    try {
      const r = rig(fixture);
      const id = await r.previewed();
      const secrets = secretsOfStaged(r.fx, id, fixture);
      expect(secrets.length).toBeGreaterThan(0);
      await r.commit(id);
      // A second run (re-run) and a cancelled run add audit rows too.
      const again = await r.previewed();
      await r.commit(again);
      const cancelled = await r.previewed(true);
      r.service.cancel(cancelled, { kind: 'owner', id: 'owner-1' });
      try { r.service.startCommit(cancelled, 'a'.repeat(64), { kind: 'owner', id: 'owner-1' }); } catch (error) { thrown.push((error as Error).message); }
      try { r.service.stage({ uploadId: 'does-not-exist', sourceKind: fixture.kind }, { kind: 'owner', id: 'owner-1' }); } catch (error) { thrown.push((error as Error).message); }
      const records = {
        outbox: JSON.stringify(r.fx.rows('SELECT * FROM audit_outbox')),
        queued: JSON.stringify(r.queued),
        errors: JSON.stringify([thrown, [id, again, cancelled].map((x) => r.run(x).error)]),
        runRows: JSON.stringify(r.fx.rows('SELECT id, source_kind, state, archive_sha256, archive_size, staged_items, staged_attachments, commit_cursor, created_items, versioned_items, unchanged_items, skipped_items, failed_items, too_large_items, preview_digest, error FROM import_runs')),
      };
      expect(JSON.parse(records.outbox).some((row: { event: string }) => row.event === 'savesphere.import-committed')).toBe(true);
      const log = output.text();
      // The scan can fail: the same strings ARE in the library the import wrote (so a leak into a record would be seen).
      const library = JSON.stringify([r.fx.rows('SELECT title FROM items'), r.fx.rows('SELECT url FROM bookmarks'), r.fx.rows('SELECT name FROM attachments')]);
      expect(secrets.some((secret) => library.includes(JSON.stringify(secret).slice(1, -1)))).toBe(true);
      for (const secret of secrets) {
        for (const [name, text] of Object.entries({ ...records, log })) expect(text, `${name}: ${secret}`).not.toContain(secret);
        // JSON-escaped forms too (a title with a quote or a non-ASCII letter).
        const escaped = JSON.stringify(secret).slice(1, -1);
        for (const [name, text] of Object.entries(records)) expect(text, `${name} (escaped): ${secret}`).not.toContain(escaped);
      }
    } finally {
      output.stop();
    }
  }, TIMEOUT);
});


describe('the size rule (PD-204) through the real importers', () => {
  const oversize = fixtures.filter(([kind]) => OVERSIZE_SOURCES[kind] !== undefined);

  it('covers the importers that read a text document, and names the rest as covered by their own specs', () => {
    expect(oversize.map(([kind]) => kind).sort()).toEqual(['evernote-enex', 'folder-markdown', 'whatsapp']);
  });

  it.each(oversize)('%s: a note over 2 MiB becomes a file item flagged too large, with its text as the original', async (kind, fixture) => {
    const source = OVERSIZE_SOURCES[kind]!;
    const w = importerWorld();
    try {
      const id = await w.previewed(kind, source.build(), source.fileName);
      expect(w.run(id).state).toBe('previewed');
      await w.commit(id);
      const run = w.run(id);
      expect(run.state).toBe('committed');
      // Flagged: by the framework (a Markdown source over the limit: the commit counts it and the report lists it) or by the importer (a chat it already made a file item of: the warning).
      const flagged = run.commit.tooLarge >= 1 || run.warnings.some((x) => x.code === 'item-too-large');
      expect(flagged).toBe(true);
      if (run.commit.tooLarge >= 1) expect(w.service.report(id).tooLarge.length).toBeGreaterThanOrEqual(1);
      const big = w.fx.rows("SELECT i.id, i.type, a.size FROM items i JOIN attachments a ON a.item_id = i.id WHERE a.role = 'original' AND a.size > ? AND i.type = 'file'", 2 * 1024 * 1024) as Array<{ id: string; type: string; size: number }>;
      expect(big.length).toBeGreaterThanOrEqual(1);
      // Not a note, so nothing of it is in a document body, and it is under the run's collection or the import's own bookmarks.
      expect(w.fx.rows("SELECT 1 AS x FROM items WHERE id = ? AND type = 'note'", big[0]!.id)).toEqual([]);
      void fixture;
    } finally {
      w.close();
    }
  }, 120_000);
});
