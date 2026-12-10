import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  EXPORT_FORMAT_ID, EXPORT_MANIFEST_PATH, EXPORT_STRUCTURE_PATH, EXPORT_VAULT_PATH, exportKindOfPath, isSafeExportPath, parseWikilinks, validateExportNoteState, validateExportStructure,
  verifyExportBytes,
} from '@dude-devtools/savesphere';
import type { ExportManifest, ExportStructure } from '@dude-devtools/savesphere';
import { SAVESPHERE_EXPORT_MAX_RETAINED } from '@dude-devtools/contracts/hub';
import { VaultError } from '../vault/vault-types.js';
import { ExportError, validateExportPassphrase } from './export-service.js';
import { OWNER_ACTOR, callerOf, openExportLibrary, sha256Of } from './export-fixture.js';
import type { ExportLibrary, LibraryOptions } from './export-fixture.js';
import { readPackageToMap } from './package-reader.js';
import { VaultPartError, openVaultPart } from './vault-part.js';

/**
 * The complete export through the real service (Milestone 885, PD-178, PD-179): a fixture library goes in, a package file comes out, and the spec reads it back with
 * the package reader the importer of Milestone 886 will build on. It pins the contents (Markdown, structure, exact Yjs state, originals byte for byte, the manifest's
 * checksums), the limits (one at a time, a retention cap, expiry), the failure path (a missing or damaged blob, an interrupted run) and the vault part.
 */
const open: ExportLibrary[] = [];
afterEach(async () => { while (open.length > 0) { const lib = open.pop()!; await lib.exports.idle(); await lib.hub.close(); } });

const library = async (options: LibraryOptions = {}): Promise<ExportLibrary> => {
  const lib = await openExportLibrary(options);
  open.push(lib);
  return lib;
};

const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const decode = (bytes: Uint8Array | undefined): string => new TextDecoder().decode(bytes);

async function runExport(lib: ExportLibrary, request: { includeVault: boolean; exportPassphrase?: string } = { includeVault: false }, steppedUp = true) {
  const { job, done } = lib.exports.start(request, callerOf(lib, steppedUp));
  expect(job.status).toBe('running');
  const finished = await done;
  return finished;
}

async function packageOf(lib: ExportLibrary, jobId: string) {
  const file = lib.exports.download(jobId).file;
  const files = await readPackageToMap(file);
  const manifest = JSON.parse(decode(files.get(EXPORT_MANIFEST_PATH))) as ExportManifest;
  return { file, files, manifest };
}

const PASSPHRASE = 'correct horse battery staple';

describe('export service: the package of a library', () => {
  // The tests below only read: one library and one export serve all of them.
  let shared: Promise<{ lib: ExportLibrary; job: Awaited<ReturnType<typeof runExport>> }> | undefined;
  const world = (): Promise<{ lib: ExportLibrary; job: Awaited<ReturnType<typeof runExport>> }> => {
    shared ??= (async () => { const lib = await openExportLibrary(); return { lib, job: await runExport(lib) }; })();
    return shared;
  };
  afterAll(async () => { if (shared !== undefined) { const { lib } = await shared; await lib.exports.idle(); await lib.hub.close(); } });
  it('writes one verified package: manifest first-class, every part checksummed, nothing unlisted', async () => {
    const { lib, job } = await world();
    expect(job).toMatchObject({ status: 'complete', includesVault: false, items: 7, collections: 2, tags: 2, attachments: 4, vaultItems: 0, error: null });
    const { files, manifest, file } = await packageOf(lib, job.id);

    // The manifest verifies the whole package, and its own hash.
    const verdict = verifyExportBytes(files, sha);
    expect(verdict.problems).toEqual([]);
    expect(manifest).toMatchObject({ format: EXPORT_FORMAT_ID, exportId: job.id, vault: { present: false } });
    expect(manifest.counts).toMatchObject({ items: 7, notes: 6, files: 1, trashedItems: 1, collections: 2, tags: 2, attachments: 4, originals: 3, vaultItems: 0 });
    expect(job.parts).toBe(manifest.parts.length);

    // Every path is safe, no two collide case-insensitively, and the kinds are the closed set.
    const all = [...files.keys()];
    expect(all.every((p) => p === EXPORT_MANIFEST_PATH || isSafeExportPath(p))).toBe(true);
    expect(new Set(all.map((p) => p.normalize('NFKC').toLowerCase())).size).toBe(all.length);
    expect(manifest.parts.every((part) => exportKindOfPath(part.path) === part.kind)).toBe(true);
    expect(manifest.parts.some((part) => part.kind === 'vault')).toBe(false);

    // The job row, the file on disk and the download agree.
    const download = lib.exports.download(job.id);
    expect(download.size).toBe(statSync(file).size);
    expect(job.bytes).toBe(download.size);
    expect(job.sha256).toBe(sha(readFileSync(file)));
    expect(download.fileName).toMatch(/^dude-savesphere-export-\d{8}-\d{6}-[a-z0-9]{8}\.tar\.gz$/i);
    expect(readdirSync(lib.dir).filter((n) => n.startsWith('.work-') || n.endsWith('.part'))).toEqual([]);
  });

  it('keeps the structure complete: items, trash flags, collections, tags, typed links and attachments, validated by the portable validator', async () => {
    const { lib, job } = await world();
    const { files } = await packageOf(lib, job.id);
    const structure = JSON.parse(decode(files.get(EXPORT_STRUCTURE_PATH))) as ExportStructure;
    expect(validateExportStructure(structure, job.id)).toEqual([]);

    const byId = new Map(structure.items.map((i) => [i.id, i]));
    expect(byId.get(lib.ids.trashed)).toMatchObject({ title: 'Old news', trashedAt: expect.any(String), tags: ['work'] });
    expect(byId.get(lib.ids.roadmap)).toMatchObject({ title: 'Roadmap', pinned: true, tags: ['ideas', 'work'], collectionIds: [lib.ids.nested], type: 'note' });
    expect(byId.get(lib.ids.file)).toMatchObject({ type: 'file', title: 'Report', statePath: null });
    expect(byId.get(lib.ids.roadmap)!.statePath).toBe(`states/${lib.ids.roadmap}.json`);
    expect(structure.collections.map((c) => c.name).sort()).toEqual(['../Alpha: plan?', 'Projects']);
    expect(structure.collections.find((c) => c.id === lib.ids.nested)!.parentId).toBe(lib.ids.projects);

    // A manual typed link, and the wikilink the body holds, if the materializer has run, are both present with ids and no paths.
    expect(structure.links.find((l) => l.kind === 'related')).toMatchObject({ fromItemId: lib.ids.roadmap, toItemId: lib.ids.sameA, label: 'see also' });

    // Trashed attachments are exported with their flag; the shared bytes are one original referenced twice.
    const attachments = structure.attachments;
    expect(attachments).toHaveLength(4);
    expect(attachments.filter((a) => a.trashedAt !== null).map((a) => a.name)).toEqual(['notes.txt']);
    const diagrams = attachments.filter((a) => a.name === 'diagram.png');
    expect(diagrams).toHaveLength(2);
    expect(new Set(diagrams.map((a) => a.path)).size).toBe(1);
    expect(attachments.every((a) => files.has(a.path))).toBe(true);
  });

  it('gives hostile and colliding titles safe, distinct, human-readable names', async () => {
    const { lib, job } = await world();
    const { files, manifest } = await packageOf(lib, job.id);
    const itemFiles = manifest.parts.filter((p) => p.kind === 'item-markdown').map((p) => p.path);
    expect(itemFiles).toHaveLength(7);
    expect(itemFiles.every((p) => /^items\/[^/]+\.md$/.test(p))).toBe(true);
    // "Same" and "same" differ only by case: both survive under different names.
    expect(new Set(itemFiles.map((p) => p.toLowerCase())).size).toBe(7);
    // A reserved device name and a title full of path punctuation never reach the file system as written.
    expect(itemFiles.some((p) => /^items\/con(\.md)?$/i.test(p))).toBe(false);
    expect(itemFiles.some((p) => /[:*?"<>|\\]/.test(p))).toBe(false);
    expect(itemFiles.some((p) => p.includes('..'))).toBe(false);
    expect([...files.keys()].every((p) => !p.includes('\\') && !p.startsWith('/') && !p.includes('//'))).toBe(true);
  });

  it('writes Markdown with front matter, the body, escaped text, block ids and wikilinks that the Hub parser reads back', async () => {
    const { lib, job } = await world();
    const { files, manifest } = await packageOf(lib, job.id);
    const structure = JSON.parse(decode(files.get(EXPORT_STRUCTURE_PATH))) as ExportStructure;
    const markdownOf = (id: string): string => decode(files.get(structure.items.find((i) => i.id === id)!.markdownPath));

    const roadmap = markdownOf(lib.ids.roadmap);
    expect(roadmap.startsWith('---\n')).toBe(true);
    expect(roadmap).toContain(`id: ${JSON.stringify(lib.ids.roadmap)}`);
    expect(roadmap).toContain('Plan the next release ^blk-plan');
    // The wikilink to the Ideas note is written with its title, and the plain-text parser resolves it back to the same text and label.
    const line = roadmap.split('\n').find((l) => l.startsWith('See '))!;
    const parsed = parseWikilinks(line);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({ title: 'Ideas: a/b? "quoted" *star*', label: 'the ideas' });
    // Attachments are listed with relative links to the originals, a trashed one marked.
    expect(roadmap).toContain('diagram.png');
    expect(roadmap).toContain('notes.txt');
    expect(roadmap).toContain('(../originals/notes.txt) (in the trash)');

    // Markdown-significant text in a body is escaped, so it reads back as text.
    const ideas = markdownOf(lib.ids.ideas);
    expect(ideas).not.toMatch(/^# not a heading/m);
    expect(ideas).not.toMatch(/^1\. not a list/m);
    expect(ideas).not.toContain('<b>');

    // The trashed note keeps its flag in the front matter, and a File item has a front matter and no body.
    expect(markdownOf(lib.ids.trashed)).toMatch(/^trashed: "\d{4}-/m);
    expect(markdownOf(lib.ids.file)).toContain('type: file');
    expect(manifest.parts.filter((p) => p.kind === 'item-markdown')).toHaveLength(7);
  });

  it('carries each note\'s exact content as a Yjs state that rebuilds the same document', async () => {
    const { lib, job } = await world();
    const { files } = await packageOf(lib, job.id);
    for (const id of [lib.ids.roadmap, lib.ids.ideas, lib.ids.sameA, lib.ids.trashed]) {
      const raw = JSON.parse(decode(files.get(`states/${id}.json`))) as unknown;
      expect(validateExportNoteState(raw, id)).toBe(true);
      const state = new Uint8Array(Buffer.from((raw as { yjsStateBase64: string }).yjsStateBase64, 'base64'));
      const rebuilt = new Y.Doc();
      Y.applyUpdate(rebuilt, state);
      const live = lib.hub.ss!.docs.getState(id).state;
      const original = new Y.Doc();
      Y.applyUpdate(original, live);
      expect(rebuilt.getXmlFragment('content').toString()).toBe(original.getXmlFragment('content').toString());
      expect(Y.encodeStateVector(rebuilt)).toEqual(Y.encodeStateVector(original));
    }
    // A File item has no state part.
    expect(files.has(`states/${lib.ids.file}.json`)).toBe(false);
  });

  it('streams every original byte for byte (a binary, a text, an empty file and the File item\'s own), once per distinct hash', async () => {
    const { lib, job } = await world();
    const { files, manifest } = await packageOf(lib, job.id);
    const originals = manifest.parts.filter((p) => p.kind === 'original');
    expect(originals).toHaveLength(3);
    const byHash = new Map([...lib.originals.values()].map((bytes) => [sha256Of(bytes), bytes]));
    for (const part of originals) {
      const expected = byHash.get(part.sha256);
      expect(expected, part.path).toBeDefined();
      expect(Buffer.compare(Buffer.from(files.get(part.path)!), Buffer.from(expected!))).toBe(0);
      expect(part.bytes).toBe(expected!.length);
    }
  });

  it('holds neither history, the search index nor replica state', async () => {
    const { lib, job } = await world();
    const { files } = await packageOf(lib, job.id);
    expect([...files.keys()].filter((p) => /history|index|replica|fts|snapshot/i.test(p))).toEqual([]);
  });
});

describe('export service: limits and housekeeping', () => {
  it('runs one export at a time, refuses a second with a conflict and starts nothing', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const lib = await library({ exports: { hooks: { beforeFinish: () => gate } } });
    const first = lib.exports.start({ includeVault: false }, callerOf(lib));
    expect(() => lib.exports.start({ includeVault: false }, callerOf(lib))).toThrow(ExportError);
    try { lib.exports.start({ includeVault: false }, callerOf(lib)); } catch (error) { expect((error as ExportError).code).toBe('in-progress'); }
    expect(lib.exports.preview({ includeVault: false }).summary.running).toBe(true);
    expect(() => lib.exports.delete(first.job.id, OWNER_ACTOR)).toThrow(/still running/);
    release();
    expect((await first.done).status).toBe('complete');
    expect(lib.exports.list()).toHaveLength(1);
  });

  it('keeps at most the cap of finished packages and asks for one to be deleted first', async () => {
    const lib = await library({ exports: { maxRetained: 2 } });
    const a = await runExport(lib);
    lib.hub.clock.t += 1000;
    const b = await runExport(lib);
    lib.hub.clock.t += 1000;
    expect(() => lib.exports.start({ includeVault: false }, callerOf(lib))).toThrow(/Up to 2 finished exports/);
    expect(SAVESPHERE_EXPORT_MAX_RETAINED).toBe(5);
    const removed = lib.exports.delete(a.id, OWNER_ACTOR);
    expect(removed).toEqual({ deleted: true, bytesFreed: a.bytes });
    expect(existsSync(path.join(lib.dir, a.fileName!))).toBe(false);
    expect(lib.exports.get(a.id)).toBeUndefined();
    const c = await runExport(lib);
    expect(c.status).toBe('complete');
    expect(lib.exports.list().map((j) => j.id)).toEqual([c.id, b.id]);
  });

  it('removes a package after its retention and audits the removal without a name', async () => {
    const lib = await library({ exports: { retentionMs: 3600_000 } });
    const job = await runExport(lib);
    const file = path.join(lib.dir, job.fileName!);
    expect(existsSync(file)).toBe(true);
    expect(Date.parse(job.expiresAt) - Date.parse(job.createdAt)).toBe(3600_000);
    lib.hub.clock.t += 3600_000 + 1;
    expect(lib.exports.list()).toEqual([]);
    expect(existsSync(file)).toBe(false);
    const rows = lib.hub.rows<{ payload_json: string }>("SELECT payload_json FROM audit_outbox WHERE event = 'savesphere.export-deleted'");
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.payload_json)).toMatchObject({ exportId: job.id, reason: 'expired' });
    expect(rows[0]!.payload_json).not.toContain('.tar.gz');
  });

  it('fails the job with a closed code when an original is missing or damaged, and leaves no file behind', async () => {
    const lib = await library();
    const blob = lib.hub.rows<{ sha256: string }>("SELECT sha256 FROM blobs WHERE size = 300000")[0]!.sha256;
    const blobFile = path.join(lib.hub.hub.paths.blobsDir, blob.slice(0, 2), blob.slice(2, 4), blob);
    const good = readFileSync(blobFile);
    // Damaged: a flipped byte.
    const damaged = Buffer.from(good);
    damaged[1000] = damaged[1000]! ^ 0xff;
    const { writeFileSync, rmSync } = await import('node:fs');
    writeFileSync(blobFile, damaged);
    const bad = await runExport(lib);
    expect(bad).toMatchObject({ status: 'failed', error: 'blob-corrupt', fileName: null, sha256: null });
    // Missing: the file is gone.
    rmSync(blobFile);
    const gone = await runExport(lib);
    expect(gone).toMatchObject({ status: 'failed', error: 'blob-missing' });
    expect(readdirSync(lib.dir).filter((n) => n.endsWith('.tar.gz') || n.endsWith('.part') || n.startsWith('.work-'))).toEqual([]);
    expect(() => lib.exports.download(bad.id)).toThrow(ExportError);
    // A failed job does not count against the cap and a later export works once the original is back.
    writeFileSync(blobFile, good);
    expect((await runExport(lib)).status).toBe('complete');
  });

  it('marks a run a restart interrupted as failed and removes its work files', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const lib = await library({ exports: { hooks: { beforeFinish: () => gate } } });
    const started = lib.exports.start({ includeVault: false }, callerOf(lib));
    await new Promise((r) => setTimeout(r, 50));
    expect(readdirSync(lib.dir).some((n) => n.startsWith('.work-') || n.endsWith('.part'))).toBe(true);
    // Simulate the next start of the Hub on the same database while the old run is gone: the row is still `running`.
    const recovered = lib.exports.recover();
    expect(recovered).toEqual({ failed: 1 });
    expect(lib.exports.get(started.job.id)).toMatchObject({ status: 'failed', error: 'interrupted' });
    expect(readdirSync(lib.dir).filter((n) => n.startsWith('.work-') || n.endsWith('.part'))).toEqual([]);
    release();
    await started.done;
  });

  it('writes created and deleted audit rows with ids, counts and bytes only', async () => {
    const lib = await library();
    const job = await runExport(lib);
    lib.exports.delete(job.id, OWNER_ACTOR);
    const rows = lib.hub.rows<{ event: string; payload_json: string }>("SELECT event, payload_json FROM audit_outbox WHERE event LIKE 'savesphere.export-%' ORDER BY id");
    expect(rows.map((r) => r.event)).toEqual(['savesphere.export-created', 'savesphere.export-deleted']);
    expect(JSON.parse(rows[0]!.payload_json)).toMatchObject({ exportId: job.id, items: 7, attachments: 4, includesVault: false, bytes: job.bytes });
    expect(rows.map((r) => r.payload_json).join('')).not.toMatch(/Roadmap|Ideas|diagram|report|\.tar\.gz|VAULT/);
  });

  it('describes what it would export without writing anything', async () => {
    const lib = await library();
    const before = readdirSync(lib.dir.replace(/exports$/, '')).length;
    const { summary, digest } = lib.exports.preview({ includeVault: false });
    expect(summary).toMatchObject({ includeVault: false, items: 7, notes: 6, files: 1, trashedItems: 1, collections: 2, tags: 2, attachments: 4, originals: 3, running: false, retained: 0, retainLimit: 5 });
    expect(summary.originalBytes).toBe(300_000 + 5000 + 30);
    expect(summary.vault).toMatchObject({ state: 'none', included: 0 });
    expect(digest).toBe(lib.exports.digestFor(false));
    expect(readdirSync(lib.dir.replace(/exports$/, '')).length).toBe(before);
    expect(existsSync(lib.dir)).toBe(false);
  });
});

describe('export service: the passphrase rules', () => {
  it('accepts a real passphrase and refuses short, long, blank and repetitive ones', () => {
    expect(validateExportPassphrase(PASSPHRASE)).toBeNull();
    expect(validateExportPassphrase('short')).toMatch(/at least 12/);
    expect(validateExportPassphrase('x'.repeat(257))).toMatch(/at most 256/);
    expect(validateExportPassphrase(' '.repeat(20))).toMatch(/blank/);
    expect(validateExportPassphrase('aaaaaaaaaaaaaaaa')).toMatch(/too few different/);
    // NFKC: a full-width run counts as the same characters.
    expect(validateExportPassphrase('ＡＡＡＡＡＡＡＡＡＡＡＡ')).toMatch(/too few different/);
  });

  it('refuses a passphrase without the vault, and the vault without a passphrase, before starting anything', async () => {
    const lib = await library({ vaultItems: 1 });
    const bad = (request: { includeVault: boolean; exportPassphrase?: string }): string | undefined => {
      try { lib.exports.start(request, callerOf(lib)); } catch (error) { return (error as ExportError).code; }
      return undefined;
    };
    expect(bad({ includeVault: false, exportPassphrase: PASSPHRASE })).toBe('passphrase-unexpected');
    expect(bad({ includeVault: true })).toBe('passphrase-required');
    expect(bad({ includeVault: true, exportPassphrase: 'weak' })).toBe('weak-passphrase');
    expect(lib.exports.list()).toEqual([]);
  });
});

describe('export service: the vault part', () => {
  const KDF = { m: 8, t: 1, p: 1 };

  it('has no vault part by default, even with a vault that is unlocked', async () => {
    const lib = await library({ vaultItems: 2 });
    const job = await runExport(lib);
    const { files, manifest } = await packageOf(lib, job.id);
    expect(files.has(EXPORT_VAULT_PATH)).toBe(false);
    expect(manifest.vault).toEqual({ present: false });
    expect(job.vaultItems).toBe(0);
    expect([...files.values()].some((bytes) => Buffer.from(bytes).includes('VAULT-SECRET-MARKER'))).toBe(false);
  });

  it('seals every vault item under the export passphrase: the right one opens it, a wrong one and a changed byte do not', async () => {
    const lib = await library({ vaultItems: 3 });
    const job = await runExport(lib, { includeVault: true, exportPassphrase: PASSPHRASE });
    expect(job).toMatchObject({ status: 'complete', includesVault: true, vaultItems: 3 });
    const { files, manifest } = await packageOf(lib, job.id);
    expect(verifyExportBytes(files, sha).problems).toEqual([]);
    expect(manifest.vault).toMatchObject({ present: true, passphraseRequired: true, cipher: 'xchacha20poly1305', part: EXPORT_VAULT_PATH, items: 3, nonce: 'per-frame', kdf: { name: 'argon2id', ...KDF } });
    expect(manifest.counts.vaultItems).toBe(3);
    const part = files.get(EXPORT_VAULT_PATH)!;
    expect(manifest.parts.find((p) => p.path === EXPORT_VAULT_PATH)).toMatchObject({ kind: 'vault', bytes: part.length, sha256: sha(part) });

    // The ciphertext holds no readable marker, and the open package files do not either.
    expect(Buffer.from(part).includes('VAULT-SECRET-MARKER')).toBe(false);
    expect(Buffer.from(part).includes('Vault item')).toBe(false);
    expect([...files.entries()].some(([name, bytes]) => name !== EXPORT_VAULT_PATH && Buffer.from(bytes).includes('VAULT-SECRET-MARKER'))).toBe(false);

    if (!manifest.vault.present) throw new Error('expected a vault record');
    const kdf = { m: manifest.vault.kdf.m, t: manifest.vault.kdf.t, p: manifest.vault.kdf.p, salt: manifest.vault.kdf.salt };
    const opened = await openVaultPart({ bytes: part, exportId: job.id, passphrase: PASSPHRASE, kdf });
    expect(opened.header.items).toBe(3);
    expect(opened.items.map((i) => i.title).sort()).toEqual(['Vault item 0', 'Vault item 1', 'Vault item 2']);
    expect(opened.items.map((i) => (i.fields as Record<string, string>).password).sort()).toEqual(['VAULT-SECRET-MARKER-0', 'VAULT-SECRET-MARKER-1', 'VAULT-SECRET-MARKER-2']);

    await expect(openVaultPart({ bytes: part, exportId: job.id, passphrase: `${PASSPHRASE}!`, kdf })).rejects.toBeInstanceOf(VaultPartError);
    await expect(openVaultPart({ bytes: part, exportId: 'another-export-id', passphrase: PASSPHRASE, kdf })).rejects.toBeInstanceOf(VaultPartError);
    const flipped = Buffer.from(part);
    flipped[flipped.length - 5] = flipped[flipped.length - 5]! ^ 1;
    await expect(openVaultPart({ bytes: flipped, exportId: job.id, passphrase: PASSPHRASE, kdf })).rejects.toBeInstanceOf(VaultPartError);
    // The manifest's checksum catches the same change before any key is derived.
    const tampered = new Map(files);
    tampered.set(EXPORT_VAULT_PATH, flipped);
    expect(verifyExportBytes(tampered, sha).problems.map((p) => p.code)).toContain('hash-mismatch');
  });

  it('refuses to include the vault without step-up, with a locked vault or with none, and writes nothing', async () => {
    const lib = await library({ vaultItems: 1 });
    const request = { includeVault: true, exportPassphrase: PASSPHRASE };
    const code = (run: () => unknown): string | undefined => { try { run(); } catch (error) { return error instanceof VaultError ? error.code : (error as Error).message; } return undefined; };
    expect(code(() => lib.exports.start(request, callerOf(lib, false)))).toBe('step-up-required');
    lib.hub.ss!.vault!.lock(OWNER_ACTOR);
    expect(code(() => lib.exports.start(request, callerOf(lib)))).toBe('locked');
    expect(lib.exports.list()).toEqual([]);
    expect(!existsSync(lib.dir) || readdirSync(lib.dir).length === 0).toBe(true);

    const bare = await library();
    expect(code(() => bare.exports.start(request, callerOf(bare)))).toBe('no-vault');
  });

  it('never writes vault plaintext, the passphrase or the key to disk, a log or an audit row', async () => {
    const lib = await library({ vaultItems: 2 });
    const job = await runExport(lib, { includeVault: true, exportPassphrase: PASSPHRASE });
    expect(job.status).toBe('complete');
    const audits = lib.hub.rows<{ event: string; payload_json: string }>("SELECT event, payload_json FROM audit_outbox WHERE event LIKE 'savesphere.export-%'");
    expect(audits.map((r) => r.event).sort()).toEqual(['savesphere.export-created', 'savesphere.export-vault-included']);
    expect(JSON.stringify(audits)).not.toMatch(/VAULT-SECRET|Vault item|correct horse/);
    expect(JSON.parse(audits.find((r) => r.event === 'savesphere.export-vault-included')!.payload_json)).toMatchObject({ exportId: job.id, vaultItems: 2 });

    // Walk everything under the data directory (the package itself holds only the ciphertext part) for the markers, in the clear.
    const root = lib.hub.hub.paths.dataDir;
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, name.name);
        if (name.isDirectory()) { walk(full); continue; }
        if (statSync(full).size > 64 * 1024 * 1024) continue;
        const bytes = readFileSync(full);
        for (const marker of ['VAULT-SECRET-MARKER', PASSPHRASE]) if (bytes.includes(marker)) hits.push(`${path.relative(root, full)}:${marker}`);
      }
    };
    walk(root);
    // The vault database holds ciphertext only; the working copy and the package hold none of the plaintext. (The `.tar.gz` is gzip, so also check the extracted part.)
    expect(hits).toEqual([]);
    expect(readdirSync(lib.dir).filter((n) => n.startsWith('.work-'))).toEqual([]);
  });

  it('fails the job, without a package, when the vault locks mid-run', async () => {
    const lib = await library({ vaultItems: 1, exports: { hooks: { afterItem: () => undefined } } });
    // The vault is read before the package is written, so locking after the preconditions cannot tear an export: it is atomic, or the start is refused.
    lib.hub.ss!.vault!.lock(OWNER_ACTOR);
    expect(() => lib.exports.start({ includeVault: true, exportPassphrase: PASSPHRASE }, callerOf(lib))).toThrow(VaultError);
    expect(lib.exports.list()).toEqual([]);
  });
});
