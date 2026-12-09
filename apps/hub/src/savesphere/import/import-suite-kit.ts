import { createReplicaService } from '../replica-service.js';
import type { ImportRunService } from './import-run-service.js';
import type { ImportCommitDeps } from './import-commit.js';
import { IMPORTER_FIXTURES, enexFile, enexNote, folderFiles, importerWorld, zipOfBytes } from './importers/importer-fixtures.js';
import type { ImporterFixture } from './importers/importer-fixtures.js';
import { whatsappAndroidChat } from './importers/importer-fixtures.js';
import { PRODUCTION_IMPORTERS } from './importers.js';
import { graphRig } from './graph/graph-fixtures.js';
import type { CaptureFixture } from '../capture/capture-fixture.js';

/**
 * Spec kit of the Track C importer suite (32-SS3, Milestone 922, PD-200, PD-201): ONE rig interface over the two ways a fixture reaches the pipeline (an upload through `importerWorld`, a Graph run through
 * `graphRig`), so a scenario is written once and runs for every registered importer. Also the output capture that backs the "no content in a log" scans, the secrets a leak scan looks for, and the oversize
 * sources of the PD-204 rule. Spec support only: production code never imports this file.
 */
type Hooks = ImportCommitDeps['hooks'];
const OWNER = { kind: 'owner' as const, id: 'owner-1' };

export interface SuiteRig {
  fixture: ImporterFixture;
  fx: CaptureFixture;
  service: ImportRunService;
  /** Every job the service queued, in order. */
  queued: Array<{ kind: string; payload?: unknown }>;
  /** Stages and parses the fixture (the edited source when `changed`) and returns the previewed run id. */
  previewed(changed?: boolean): Promise<string>;
  /** Starts the commit with the preview's digest and runs it to its end (it may throw when a hook crashes it). */
  commit(runId: string): Promise<void>;
  /** The commit job again, after a crash (a restarted attempt). */
  resume(runId: string): Promise<void>;
  /** The commit job with a custom `attempt` (the queue's retry). */
  run(runId: string): NonNullable<ReturnType<ImportRunService['get']>>;
  close(): void;
}

export interface RigOptions { batchMax?: number; hooks?: Hooks }

export function openSuiteRig(fixture: ImporterFixture, options: RigOptions = {}): SuiteRig {
  if (fixture.graph === undefined) {
    const w = importerWorld(undefined, { ...(options.batchMax === undefined ? {} : { batchMax: options.batchMax }), ...(options.hooks === undefined ? {} : { hooks: options.hooks }) });
    return {
      fixture, fx: w.fx, service: w.service, queued: w.queued,
      previewed: (changed = false) => w.previewed(fixture.kind, changed ? fixture.buildChanged() : fixture.build(), fixture.fileName),
      commit: (id) => w.commit(id),
      resume: async (id) => { await w.service.runCommit({ runId: id }, 2); },
      run: (id) => w.run(id),
      close: () => w.close(),
    };
  }
  const rig = graphRig({ ...(options.batchMax === undefined ? {} : { batchMax: options.batchMax }), ...(options.hooks === undefined ? {} : { hooks: options.hooks }) });
  fixture.graph.populate(rig.fake);
  let connection: string | undefined;
  let edited = false;
  return {
    fixture, fx: rig.fx, service: rig.service, queued: rig.queued,
    async previewed(changed = false) {
      connection ??= await rig.link(fixture.graph!.account);
      if (changed && !edited) { fixture.graph!.edit!(rig.fake); edited = true; }
      return rig.runToPreview(connection, fixture.kind as 'onenote' | 'teams');
    },
    async commit(id) {
      const digest = rig.service.preview(id).digest;
      rig.service.startCommit(id, digest, OWNER);
      await rig.drain();
    },
    resume: async (id) => { await rig.service.runCommit({ runId: id }, 2); },
    run: (id) => rig.run(id),
    close: () => rig.close(),
  };
}

// ---- what a run leaves behind ---------------------------------------------------------------------------------------------------------------------------

export const count = (fx: CaptureFixture, table: string, where = ''): number => fx.count(table, where);

/** The item rows an import wrote (everything but the report note). */
export function importedItems(fx: CaptureFixture): Array<{ id: string; type: string; title: string; inbox_at: string | null; inbox_reason: string | null; trashed_at: string | null }> {
  return fx.rows("SELECT id, type, title, inbox_at, inbox_reason, trashed_at FROM items WHERE title NOT LIKE 'Import report:%' ORDER BY created_at, id") as never;
}

/** The pieces of an archive's content a log, an audit row or an error text must never carry: titles, addresses, source ids, attachment and folder names, and the first words of a body. */
export function secretsOfStaged(fx: CaptureFixture, runId: string, fixture: ImporterFixture): string[] {
  const rows = fx.rows('SELECT source_id, title, url, collection_path_json, attachments_json, body_text FROM import_staged_items WHERE run_id = ?', runId) as Array<{ source_id: string; title: string; url: string | null; collection_path_json: string; attachments_json: string; body_text: string | null }>;
  const out = new Set<string>();
  const add = (value: unknown): void => { if (typeof value === 'string' && value.trim().length >= 5) out.add(value.trim().slice(0, 80)); };
  for (const r of rows) {
    add(r.title); add(r.url); add(r.source_id);
    for (const segment of JSON.parse(r.collection_path_json) as string[]) add(segment);
    for (const a of JSON.parse(r.attachments_json) as Array<{ name?: string }>) add(a.name);
    // A run of words from the middle of the body: the part of a note a title or a warning would never repeat.
    const body = (r.body_text ?? '').replace(/\s+/g, ' ').trim();
    if (body.length >= 40) add(body.slice(10, 40));
  }
  add(fixture.fileName.replace(/\.[a-z0-9]+$/i, ''));
  // Words that are legitimately part of an audit row or a closed word (the kind, the label) are not secrets.
  const label = (PRODUCTION_IMPORTERS.find((p) => p.kind === fixture.kind)?.label ?? '').toLowerCase();
  return [...out].filter((s) => !fixture.kind.includes(s.toLowerCase()) && !label.includes(s.toLowerCase()) && !/^imported?:/i.test(s));
}

// ---- output capture -------------------------------------------------------------------------------------------------------------------------------------

/** Everything written to the console, stdout and stderr while it is open: the in-process stand-in for the Hub log. */
export function captureOutput(): { text(): string; stop(): void } {
  const chunks: string[] = [];
  const methods = ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const;
  const saved = methods.map((m) => [m, console[m]] as const);
  for (const [m] of saved) console[m] = ((...args: unknown[]) => { chunks.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); }) as never;
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: unknown) => { chunks.push(String(chunk)); return true; }) as never;
  process.stderr.write = ((chunk: unknown) => { chunks.push(String(chunk)); return true; }) as never;
  return {
    text: () => chunks.join('\n'),
    stop: () => { for (const [m, fn] of saved) console[m] = fn; process.stdout.write = out as never; process.stderr.write = err as never; },
  };
}

/** What the replica (sync) would copy: the counts of its first-sync preview. A staged item must never be in them. */
export const replicaCounts = (fx: CaptureFixture): { items: number; attachments: number; collections: number } => {
  const replicas = createReplicaService(fx.ctx);
  if (replicas.get('suite-device') === undefined) replicas.enable('suite-device', 'desktop');
  const preview = replicas.preview('suite-device');
  return { items: preview.counts.items, attachments: preview.counts.attachments, collections: preview.counts.collections };
};

// ---- the oversize sources (PD-204) ----------------------------------------------------------------------------------------------------------------------

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

/** A source whose ONE note is over the 2 MiB Markdown limit, by importer (the others have their own oversize specs). */
export const OVERSIZE_SOURCES: Record<string, { fileName: string; build(): Uint8Array } | undefined> = {
  'evernote-enex': {
    fileName: 'Big.enex',
    build: () => utf8(enexFile([enexNote({ title: 'Oversize note', guid: 'big-1', created: '20240131T101500Z', enml: `<div>${Array.from({ length: 30_000 }, (_, i) => `<div>line ${i} ${'lorem ipsum '.repeat(8)}</div>`).join('')}</div>` })])),
  },
  'folder-markdown': { fileName: 'Big.zip', build: () => zipOfBytes({ ...folderFiles(), 'Big.md': utf8(`# Big\n\n${'lorem ipsum dolor sit amet. '.repeat(90_000)}\n`) }) },
  whatsapp: {
    fileName: 'WhatsApp Chat with Trip.zip',
    build: () => zipOfBytes({ 'WhatsApp Chat with Trip.txt': utf8(`${whatsappAndroidChat()}${Array.from({ length: 30_000 }, (_, i) => `${String(1 + (i % 28)).padStart(2, '0')}/${String(1 + (Math.floor(i / 28) % 12)).padStart(2, '0')}/${2025 + Math.floor(i / 336)}, 10:00 - Alice: filler message number ${i} with some more text to fill the note up`).join('\n')}\n`) }),
  },
};

export { IMPORTER_FIXTURES };
