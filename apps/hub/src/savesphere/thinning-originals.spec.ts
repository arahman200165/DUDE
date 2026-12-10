import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_TIER_SETTINGS, MS_PER_DAY, TIER_LIMITS, noteBodyDocId } from '@dude-devtools/savesphere';
import { MIN_BLOB_GC_GRACE_MS, applyBlobGc, previewBlobGc } from '../blobs/blob-gc.js';
import { ConfirmationStore } from '../security/confirmation-store.js';
import { OWNER_PRINCIPAL, openAttachmentsFixture, sha256Of } from './attachments-fixture.js';
import { TRASH_RETENTION_MS } from './items-service.js';
import { OWNER } from './notes-fixture.js';
import { createDocServices } from './docs/wire.js';
import type { DocStore } from './docs/doc-store.js';
import { createHistoryService } from './history-service.js';
import type { HistoryService } from './history-service.js';
import { startHistoryThinning } from './history-job.js';
import { createPurgeService } from './purge-service.js';
import type { PurgeService } from './purge-service.js';
import { startTrashMarking } from './trash-job.js';

/**
 * 32-SS2 exit gate (Milestone 887, PD-165, PD-167, PD-180): thinning without touching originals. Three years of history built with the fixture's fake clock over a real
 * savesphere.db and a real blob store (originals and attachments uploaded the way a client uploads them), thinned by the daily job's own entry point, and compared with an
 * independent reading of the tier rule. The unit rules are in `history-service.spec.ts`; this proves them end to end next to the blobs they must never reach.
 *
 * Snapshot STATE lives in `doc_snapshots` rows (there is no separate "history blob"), so "history-snapshot blobs" here are the snapshot rows' own bytes, hashed before and
 * after like the original files are.
 */
const NOW_ISO = '2026-06-01T12:00:00.000Z';

interface Fixture extends ReturnType<typeof openAttachmentsFixture> {
  docs: DocStore;
  history: HistoryService;
  purge: PurgeService;
  file(sha: string): string;
}
const open: Fixture[] = [];
afterEach(() => { vi.useRealTimers(); for (const fx of open.splice(0)) { fx.docs.dispose(); fx.close(); } });

function fixture(): Fixture {
  const base = openAttachmentsFixture(NOW_ISO);
  const docs = createDocServices({ ctx: base.ctx, links: base.links });
  base.bindDocs({ ensureDoc: (id) => docs.ensureDoc(id), copyDoc: (from, to) => { docs.copyDoc(from, to); } });
  const history = createHistoryService(base.ctx, { items: base.items, docs });
  const purge = createPurgeService(base.ctx, { items: base.items, attachments: base.attachments, docs: { evict: (id) => docs.evict(id) }, blobs: base.blobs });
  const fx: Fixture = { ...base, docs, history, purge, file: (sha) => path.join(base.paths.blobsDir, sha.slice(0, 2), sha.slice(2, 4), sha) };
  open.push(fx);
  return fx;
}

const digest = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');
const iso = (ms: number): string => new Date(ms).toISOString();
const text = (value: string): Uint8Array => new TextEncoder().encode(value);

/** Everything a blob or an attachment row says, as one stable string: it must be identical before and after any history or trash job. */
function blobRows(fx: Fixture): string {
  return JSON.stringify({
    blobs: fx.rows('SELECT * FROM blobs ORDER BY sha256'),
    refs: fx.rows('SELECT * FROM blob_refs ORDER BY blob_sha256, owner_kind, owner_id'),
    attachments: fx.rows('SELECT * FROM attachments ORDER BY id'),
  });
}
/** The bytes and the modification time of a blob file, which a job must leave exactly as they were. */
const fileState = (fx: Fixture, sha: string): { hash: string; mtimeMs: number; size: number } => {
  const file = fx.file(sha);
  return { hash: digest(readFileSync(file)), mtimeMs: statSync(file).mtimeMs, size: statSync(file).size };
};

interface Built {
  note: string;
  revisionsOf: string;
  fileItem: string;
  originals: Array<{ sha: string; name: string; bytes: Uint8Array }>;
  attachmentSha: string;
  /** Every snapshot row's id, kind and creation time, as inserted. */
  snapshots: Array<{ id: string; kind: string; at: number }>;
  revisions: Array<{ revision: number; at: number }>;
}

/**
 * A history across three years, built with the fake clock: a note with idle snapshots (six hours apart for 80 days, three a day from day 91 to 364, two every ten days
 * from 366 to 1095, plus a named, a pre-restore and a restore-base snapshot older than everything), a note whose metadata revisions are spread the same way, and two File
 * items whose originals are real uploaded files, back-dated to three years ago, plus one note attachment.
 */
async function buildHistory(fx: Fixture): Promise<Built> {
  const now = fx.now();
  const note = fx.items.create({ type: 'note', title: 'History note' }, OWNER).id;
  const revisionsOf = fx.items.create({ type: 'note', title: 'Revision note' }, OWNER).id;
  const snapshots: Built['snapshots'] = [];
  fx.db.exec('BEGIN'); // one transaction: a thousand autocommitted inserts would each wait for the disk
  const insertSnapshot = (id: string, kind: string, at: number): void => {
    fx.db.prepare('INSERT INTO doc_snapshots(id, doc_id, item_id, seq, state, bytes, kind, created_at) VALUES(?, ?, ?, 0, ?, 4, ?, ?)').run(id, noteBodyDocId(note), note, new Uint8Array([1, 2, 3, snapshots.length & 255]), kind, iso(at));
    snapshots.push({ id, kind, at });
  };
  for (let hours = 6; hours <= 80 * 24; hours += 6) insertSnapshot(`recent-${hours}`, 'idle', now - hours * 3_600_000);
  for (let day = 91; day <= 364; day += 1) for (const hour of [2, 9, 20]) insertSnapshot(`day-${day}-${hour}`, 'idle', now - day * MS_PER_DAY + hour * 3_600_000);
  for (let day = 366; day <= 1095; day += 10) for (const hour of [4, 15]) insertSnapshot(`month-${day}-${hour}`, 'idle', now - day * MS_PER_DAY + hour * 3_600_000);
  insertSnapshot('named-old', 'named', now - 1100 * MS_PER_DAY);
  insertSnapshot('pre-old', 'pre-restore', now - 1100 * MS_PER_DAY + 3_600_000);
  insertSnapshot('base-old', 'restore-base', now - 1100 * MS_PER_DAY + 7_200_000);

  const revisions: Built['revisions'] = [];
  fx.db.prepare('DELETE FROM item_revisions WHERE item_id = ?').run(revisionsOf);
  let revision = 1;
  const insertRevision = (at: number): void => {
    fx.db.prepare('INSERT INTO item_revisions(item_id, revision, title, pinned, archived, trashed, created_at) VALUES(?, ?, ?, 0, 0, 0, ?)').run(revisionsOf, revision, `r${revision}`, iso(at));
    revisions.push({ revision, at });
    revision += 1;
  };
  for (let day = 1095; day >= 366; day -= 5) for (const hour of [1, 13]) insertRevision(now - day * MS_PER_DAY + hour * 3_600_000);
  for (let day = 364; day >= 91; day -= 1) for (const hour of [3, 17]) insertRevision(now - day * MS_PER_DAY + hour * 3_600_000);
  for (let day = 60; day >= 1; day -= 3) insertRevision(now - day * MS_PER_DAY);
  fx.db.prepare('UPDATE items SET revision = ? WHERE id = ?').run(revision - 1, revisionsOf);
  fx.db.exec('COMMIT');

  const originals: Built['originals'] = [];
  let fileItem = '';
  for (const name of ['scan-2023.pdf', 'contract.docx']) {
    const bytes = text(`the original bytes of ${name} `.repeat(40));
    const created = fx.attachments.createFileItem({ file: { uploadId: await fx.upload(bytes, { name, mime: 'application/octet-stream' }) } }, OWNER, OWNER_PRINCIPAL);
    originals.push({ sha: sha256Of(bytes), name, bytes });
    fileItem = created.item.id;
  }
  const attachmentBytes = text('a note attachment, not an original');
  fx.attachments.add(note, { uploadId: await fx.upload(attachmentBytes, { name: 'side.txt', mime: 'text/plain' }) }, OWNER, OWNER_PRINCIPAL);
  // Three years old, like the history: age must never matter to a file.
  const ancient = iso(now - 1095 * MS_PER_DAY);
  fx.db.prepare('UPDATE attachments SET created_at = ?').run(ancient);
  fx.db.prepare('UPDATE blobs SET created_at = ?').run(ancient);
  return { note, revisionsOf, fileItem, originals, attachmentSha: sha256Of(attachmentBytes), snapshots, revisions };
}

/** The tier rule read independently of the planner: everything within `keepAll`, then the newest per UTC day to `dailyUntil`, then the newest per UTC month, per kind. */
function expectedSurvivors(entries: ReadonlyArray<{ id: string; kind: string; at: number }>, now: number, tiers: { keepAllDays: number; dailyUntilDays: number }, always: ReadonlySet<string>): Set<string> {
  const kept = new Set<string>();
  const newest = new Map<string, { id: string; at: number }>();
  for (const e of entries) {
    const age = (now - e.at) / MS_PER_DAY;
    if (always.has(e.kind) || age <= tiers.keepAllDays) { kept.add(e.id); continue; }
    const d = new Date(e.at);
    const month = `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}`;
    const key = age <= tiers.dailyUntilDays ? `${e.kind}|day|${month}-${d.getUTCDate()}` : `${e.kind}|month|${month}`;
    const cur = newest.get(key);
    if (cur === undefined || e.at > cur.at || (e.at === cur.at && e.id > cur.id)) newest.set(key, e);
  }
  for (const e of newest.values()) kept.add(e.id);
  return kept;
}

const survivingSnapshots = (fx: Fixture): Array<{ id: string; created_at: string; state: Uint8Array }> => fx.rows('SELECT id, created_at, state FROM doc_snapshots ORDER BY created_at, id');
const survivingRevisions = (fx: Fixture, itemId: string): number[] => fx.rows<{ revision: number }>('SELECT revision FROM item_revisions WHERE item_id = ? ORDER BY revision', itemId).map((r) => r.revision);

/** Runs the job through its real entry point (one timer tick), as the Hub does once a day. */
function runThinJob(fx: Fixture): void {
  vi.useFakeTimers();
  const stop = startHistoryThinning(fx.history, { initialDelayMs: 1, intervalMs: 24 * 3600_000 });
  vi.advanceTimersByTime(1);
  stop();
  vi.useRealTimers();
}

describe('thinning three years of history (PD-165) beside originals', () => {
  it('keeps everything inside 90 days, the newest per day to a year and the newest per month after, and every named, pre-restore and restore-base snapshot', async () => {
    const fx = fixture();
    const built = await buildHistory(fx);
    const now = fx.now();
    const total = built.snapshots.length;
    expect(total).toBeGreaterThan(900);

    const before = new Map(survivingSnapshots(fx).map((r) => [r.id, digest(r.state)]));
    runThinJob(fx);

    const after = survivingSnapshots(fx);
    const keptIds = new Set(after.map((r) => r.id));
    const expected = expectedSurvivors(built.snapshots, now, DEFAULT_TIER_SETTINGS, new Set(['named', 'pre-restore', 'restore-base']));
    expect([...keptIds].sort()).toEqual([...expected].sort());
    expect(keptIds.size).toBeLessThan(total);

    // The three bands, spelled out against the bucket counts rather than the reference function.
    const ageDays = (id: string): number => (now - built.snapshots.find((s) => s.id === id)!.at) / MS_PER_DAY;
    const idle = after.filter((r) => !/^(named|pre|base)-old$/.test(r.id));
    expect(idle.filter((r) => ageDays(r.id) <= 90)).toHaveLength(built.snapshots.filter((s) => s.id.startsWith('recent-')).length);
    const daily = idle.filter((r) => ageDays(r.id) > 90 && ageDays(r.id) <= 365);
    const days = new Set(daily.map((r) => r.created_at.slice(0, 10)));
    expect(daily).toHaveLength(days.size); // exactly one per day
    expect(daily.length).toBeGreaterThanOrEqual(270);
    const monthly = idle.filter((r) => ageDays(r.id) > 365);
    const months = new Set(monthly.map((r) => r.created_at.slice(0, 7)));
    expect(monthly).toHaveLength(months.size); // exactly one per month
    // Within every bucket the NEWEST version survived.
    for (const day of days) {
      const newestOfDay = built.snapshots.filter((s) => s.id.startsWith('day-') && iso(s.at).slice(0, 10) === day).sort((a, b) => b.at - a.at)[0]!;
      expect(keptIds.has(newestOfDay.id), `newest of ${day}`).toBe(true);
    }
    for (const id of ['named-old', 'pre-old', 'base-old']) expect(keptIds.has(id), id).toBe(true);
    // A survivor is untouched: the state bytes are what they were.
    for (const row of after) expect(digest(row.state), row.id).toBe(before.get(row.id));

    // A second run finds nothing to do (idempotent).
    runThinJob(fx);
    expect(survivingSnapshots(fx)).toHaveLength(after.length);
  });

  it('thins metadata revisions like snapshots: the newest per day and per month survive, the current revision always does', async () => {
    const fx = fixture();
    const built = await buildHistory(fx);
    const now = fx.now();
    const current = Math.max(...built.revisions.map((r) => r.revision));
    runThinJob(fx);
    const kept = new Set(survivingRevisions(fx, built.revisionsOf));
    const expected = expectedSurvivors(built.revisions.map((r) => ({ id: String(r.revision), kind: 'metadata', at: r.at })), now, DEFAULT_TIER_SETTINGS, new Set());
    expect([...kept].map(String).sort()).toEqual([...expected].sort());
    expect(kept.has(current)).toBe(true);
    expect(kept.size).toBeLessThan(built.revisions.length);
    // The note's snapshots and these revisions are separate kinds: thinning one never removes the other.
    expect(fx.rows('SELECT COUNT(*) AS n FROM doc_snapshots')[0]).not.toEqual({ n: 0 });
  });

  it('never touches an original or an attachment: no row, no reference, no byte and no modification time changes, in any run', async () => {
    const fx = fixture();
    const built = await buildHistory(fx);
    const rowsBefore = blobRows(fx);
    const filesBefore = built.originals.map((o) => ({ ...fileState(fx, o.sha), sha: o.sha }));
    const attachmentBefore = fileState(fx, built.attachmentSha);
    expect(fx.rows("SELECT COUNT(*) AS n FROM attachments WHERE role = 'original'")[0]).toEqual({ n: 2 });
    // The files really are the bytes that were uploaded.
    for (const o of built.originals) expect(fileState(fx, o.sha).hash).toBe(digest(o.bytes));

    runThinJob(fx);
    fx.advance(40 * MS_PER_DAY);
    runThinJob(fx);
    // The owner tightens the tiers to their floors and thins again: still no original is reached.
    fx.history.updateSettings({ keepAllDays: TIER_LIMITS.keepAllDays.min, dailyUntilDays: TIER_LIMITS.dailyUntilDays.min }, OWNER);
    runThinJob(fx);

    expect(blobRows(fx)).toBe(rowsBefore);
    for (const before of filesBefore) {
      expect(existsSync(fx.file(before.sha))).toBe(true);
      expect(fileState(fx, before.sha)).toEqual({ hash: before.hash, mtimeMs: before.mtimeMs, size: before.size });
    }
    expect(fileState(fx, built.attachmentSha)).toEqual(attachmentBefore);
    // Thinning removed history only: both File items and the note are still there with their attachments.
    expect(fx.rows("SELECT COUNT(*) AS n FROM attachments WHERE role = 'original'")[0]).toEqual({ n: 2 });
    expect(fx.items.get(built.fileItem)).toBeDefined();
    expect(fx.attachments.list(built.fileItem)).toHaveLength(1);
  });

  it('applies the owner tiers retroactively and never below the floors; a refused setting stores nothing and thins nothing', async () => {
    const fx = fixture();
    const built = await buildHistory(fx);
    const now = fx.now();
    runThinJob(fx);
    const defaultCount = survivingSnapshots(fx).length;

    // Below a floor: refused with every reason, nothing stored, the next run behaves exactly as before.
    for (const bad of [{ keepAllDays: TIER_LIMITS.keepAllDays.min - 1, dailyUntilDays: 365 }, { keepAllDays: 30, dailyUntilDays: TIER_LIMITS.dailyUntilDays.min - 1 }, { keepAllDays: 80, dailyUntilDays: 100 }]) {
      expect(() => fx.history.updateSettings(bad, OWNER)).toThrow();
    }
    expect(fx.history.getSettings().tiers).toEqual(DEFAULT_TIER_SETTINGS);
    runThinJob(fx);
    expect(survivingSnapshots(fx)).toHaveLength(defaultCount);

    // At the floors (14 days all, then daily to 90): the plan is the independent rule at those tiers, applied to what the defaults left.
    const floors = { keepAllDays: TIER_LIMITS.keepAllDays.min, dailyUntilDays: TIER_LIMITS.dailyUntilDays.min };
    fx.history.updateSettings(floors, OWNER);
    runThinJob(fx);
    const afterFloors = new Set(survivingSnapshots(fx).map((r) => r.id));
    const survivorsOfDefault = built.snapshots.filter((s) => expectedSurvivors(built.snapshots, now, DEFAULT_TIER_SETTINGS, new Set(['named', 'pre-restore', 'restore-base'])).has(s.id));
    const expectedAtFloors = expectedSurvivors(survivorsOfDefault, now, floors, new Set(['named', 'pre-restore', 'restore-base']));
    expect([...afterFloors].sort()).toEqual([...expectedAtFloors].sort());
    expect(afterFloors.size).toBeLessThan(defaultCount);
    // Inside the floor's keep-all period nothing is ever thinned: history cannot be turned off.
    for (const s of built.snapshots.filter((x) => (now - x.at) / MS_PER_DAY <= TIER_LIMITS.keepAllDays.min)) expect(afterFloors.has(s.id), s.id).toBe(true);
    for (const id of ['named-old', 'pre-old', 'base-old']) expect(afterFloors.has(id), id).toBe(true);

    // Widening the tiers again never brings anything back: thinning only ever removes.
    fx.history.updateSettings({ keepAllDays: 3000, dailyUntilDays: 3650 }, OWNER);
    runThinJob(fx);
    expect(survivingSnapshots(fx)).toHaveLength(afterFloors.size);
  });

  it('writes one audit row of counts only, and none for a run that removed nothing', async () => {
    const fx = fixture();
    await buildHistory(fx);
    runThinJob(fx);
    const rows = fx.outbox().filter((r) => r.event === 'savesphere.history-thinned');
    expect(rows).toHaveLength(1);
    expect(Object.keys(JSON.parse(rows[0]!.payload_json)).sort()).toEqual(['items', 'revisions', 'snapshots']);
    runThinJob(fx);
    expect(fx.outbox().filter((r) => r.event === 'savesphere.history-thinned')).toHaveLength(1);
  });
});

describe('the trash-mark job and the blob sweep leave originals alone (PD-167)', () => {
  it('the daily trash-mark job only sets purge_eligible: no item, attachment, blob row or file is deleted', async () => {
    const fx = fixture();
    const built = await buildHistory(fx);
    // A trashed File item (its original is the item's own file) and a trashed note with an attachment, both past retention; one trashed just now.
    const oldFile = fx.items.create({ type: 'file', title: 'Old file' }, OWNER);
    const fileBytes = text('original of the trashed file');
    fx.attachments.add(oldFile.id, { uploadId: await fx.upload(fileBytes, { name: 'old.bin' }) }, OWNER, OWNER_PRINCIPAL);
    fx.items.trash(oldFile.id, OWNER);
    fx.items.trash(built.note, OWNER);
    fx.advance(TRASH_RETENTION_MS + 60_000);
    const fresh = fx.items.create({ type: 'note', title: 'Fresh trash' }, OWNER);
    fx.items.trash(fresh.id, OWNER);

    const counts = (): Record<string, number> => Object.fromEntries(['items', 'attachments', 'blobs', 'blob_refs', 'doc_snapshots', 'tombstones'].map((t) => [t, (fx.rows(`SELECT COUNT(*) AS n FROM ${t}`)[0] as { n: number }).n]));
    const revisionCount = (): number => (fx.rows('SELECT COUNT(*) AS n FROM item_revisions')[0] as { n: number }).n;
    const revisionsBefore = revisionCount();
    const before = counts();
    const rowsBefore = blobRows(fx);
    const files = [...built.originals.map((o) => o.sha), sha256Of(fileBytes), built.attachmentSha].map((sha) => ({ sha, ...fileState(fx, sha) }));

    vi.useFakeTimers();
    const stop = startTrashMarking(fx.purge, { initialDelayMs: 1 });
    vi.advanceTimersByTime(1);
    stop();
    vi.useRealTimers();

    expect(counts(), 'nothing was deleted').toEqual(before);
    // Marking is itself a metadata change, so a history version may be ADDED for each marked item; none is removed.
    expect(revisionCount()).toBeGreaterThanOrEqual(revisionsBefore);
    expect(blobRows(fx).replaceAll(/"purge_eligible":[01]/g, '')).toBe(rowsBefore.replaceAll(/"purge_eligible":[01]/g, ''));
    for (const f of files) expect(fileState(fx, f.sha), f.sha).toEqual({ hash: f.hash, mtimeMs: f.mtimeMs, size: f.size });
    expect(fx.items.get(oldFile.id)).toMatchObject({ purgeEligible: true });
    expect(fx.items.get(built.note)).toMatchObject({ purgeEligible: true });
    expect(fx.items.get(fresh.id)!.purgeEligible).toBe(false);
    expect(fx.items.get(built.fileItem)!.purgeEligible).toBe(false);
    const marks = fx.outbox().filter((r) => r.event === 'savesphere.trash-expiry-marked');
    expect(marks.map((r) => JSON.parse(r.payload_json))).toEqual([{ count: 2 }]);
  });

  it('a purge removes only what it was asked to, and the blob sweep afterwards leaves every referenced original and attachment alone', async () => {
    const fx = fixture();
    const built = await buildHistory(fx);
    const doomedBytes = text('only in the doomed note');
    const doomed = fx.items.create({ type: 'note', title: 'Doomed' }, OWNER);
    fx.attachments.add(doomed.id, { uploadId: await fx.upload(doomedBytes, { name: 'doomed.txt', mime: 'text/plain' }) }, OWNER, OWNER_PRINCIPAL);
    const doomedSha = sha256Of(doomedBytes);
    fx.items.trash(doomed.id, OWNER);
    fx.advance(TRASH_RETENTION_MS + 1000);
    fx.purge.markExpired();
    const keep = [...built.originals.map((o) => ({ sha: o.sha, hash: digest(o.bytes) })), { sha: built.attachmentSha, hash: digest(text('a note attachment, not an original')) }];
    const keepRows = fx.rows('SELECT * FROM attachments WHERE item_id <> ? ORDER BY id', doomed.id);
    const stateBefore = keep.map((k) => ({ ...k, ...fileState(fx, k.sha) }));

    const result = await fx.purge.apply(fx.purge.plan({}), OWNER);
    expect(result).toMatchObject({ purged: 1, attachments: 1, blobsDeleted: 1 });
    expect(existsSync(fx.file(doomedSha))).toBe(false);

    // The sweep: nothing referenced is ever a candidate, however old, and applying it deletes nothing that is referenced.
    fx.advance(MIN_BLOB_GC_GRACE_MS + 1000);
    const confirmations = new ConfirmationStore();
    const preview = previewBlobGc({ db: fx.db, store: fx.blobs, confirmations, now: fx.now }, { graceMs: MIN_BLOB_GC_GRACE_MS });
    for (const k of keep) expect(preview.plan.blobs.map((b) => b.sha256), k.sha).not.toContain(k.sha);
    await applyBlobGc({ db: fx.db, store: fx.blobs, confirmations, now: fx.now }, { plan: preview.plan, confirmToken: preview.confirmToken });

    for (const k of stateBefore) {
      expect(existsSync(fx.file(k.sha)), k.sha).toBe(true);
      expect(fileState(fx, k.sha), k.sha).toEqual({ hash: k.hash, mtimeMs: k.mtimeMs, size: k.size });
    }
    expect(fx.rows('SELECT * FROM attachments WHERE item_id <> ? ORDER BY id', doomed.id)).toEqual(keepRows);
    expect(fx.rows("SELECT COUNT(*) AS n FROM attachments WHERE role = 'original'")[0]).toEqual({ n: 2 });
    for (const k of keep) expect(fx.rows('SELECT COUNT(*) AS n FROM blob_refs WHERE blob_sha256 = ?', k.sha)[0], k.sha).toEqual({ n: 1 });
  });
});
