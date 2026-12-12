import { describe, expect, it, vi } from 'vitest';
import { createUuidv7Generator } from '@dude-devtools/savesphere/ids';
import { createFakeCaptureFs } from '../capture/capture-fs.testing';
import { CaptureQueueError, createCaptureQueueStore } from '../capture/store';
import { addScanToNote, countWaitingScanPages, drainPendingScanPages, saveScanAsPdfItem, sweepScans, type NewPdfDeps, type NotePagesDeps } from './destinations';
import { parseManifest } from './pending';
import {
  DAY_MS, NOTE, SCAN_A, SCAN_B, answerOf, createFakeAttach, useSpies, createFakeScanFs, pageSha, pagesOf, scanFiles, type PageBehaviour,
} from './scanner-replay.testing';

useSpies(vi.fn);

/**
 * The Milestone 982 scanner queue-replay matrix (32-SS4 Track B gate, PD-228): the scanner's two destinations replayed over fakes (the REAL capture queue store over an in-memory file layer for "New PDF item";
 * the real planner and drain over an in-memory scan directory layer for "Add to this note"). Every row is one way an app kill, a lost connection, a Hub refusal or a repeated delivery could duplicate or lose a
 * scan, and what must be true afterwards. The call logs are shared so the ORDER of effects is asserted, not just the end state. No timers: every wait is an explicit await.
 */

const CLOCK = Date.UTC(2026, 11, 12, 10, 0);

// ---- scan -> New PDF item (the capture queue) -----------------------------------------------------------------------------------------------------------

function pdfRig() {
  const capture = createFakeCaptureFs();
  const sourceOf = (id: string): string => `file:///data/user/0/app/files/savesphere-scan/${id}/scan.pdf`;
  const present = new Set<string>();
  const addScan = (id: string): void => { capture.addSource(sourceOf(id), 90_000); present.add(sourceOf(id)); };
  let counter = 0;
  const newKey = createUuidv7Generator(() => CLOCK, () => Uint8Array.from({ length: 10 }, (_, i) => (counter + i * 7) & 0xff));
  const store = createCaptureQueueStore({ fs: capture, now: () => CLOCK, newKey: () => { counter += 1; return newKey(); }, hashFile: async () => null });
  const log = capture.log;
  const deps = (over: Partial<NewPdfDeps> = {}): NewPdfDeps & { created: ReturnType<typeof vi.fn> } => {
    const created = vi.fn(async (draft: Parameters<NewPdfDeps['createCapture']>[0]) => {
      // The scan directory's file is read by the queue's own copy: once the native discard removed it, the queue cannot copy it again.
      if (draft.files?.some(file => !present.has(file.sourceUri))) throw new CaptureQueueError('file-unreadable', 'gone');
      return store.create(draft);
    });
    return {
      createCapture: created, created,
      afterQueued: () => { log.push('after-queued'); },
      discardScan: async id => { log.push(`discard:${id}`); present.delete(sourceOf(id)); },
      now: () => CLOCK, ...over,
    };
  };
  return { capture, store, log, deps, addScan, present };
}

describe('scan result -> New PDF item (the 32-SS3 capture queue)', () => {
  it('queues the PDF as one file capture, schedules the upload, and removes the scan only after the queue acknowledged the bytes', async () => {
    const r = pdfRig();
    r.addScan(SCAN_A);
    const outcome = await saveScanAsPdfItem(r.deps(), answerOf(SCAN_A));
    expect(outcome.ok).toBe(true);
    const scan = await r.store.scan();
    expect(scan.captures).toHaveLength(1);
    const [queued] = scan.captures;
    expect(queued!.envelope.files).toHaveLength(1);
    expect(queued!.envelope.files[0]).toMatchObject({ mime: 'application/pdf', size: 90_000 });
    expect(queued!.envelope.files[0]!.name).toMatch(/^Scan \d{4}-\d\d-\d\d \d\d\.\d\d\.pdf$/);
    expect(queued!.status.state).toBe('locally-saved');
    const entries = r.log.map(entry => entry.replaceAll(`${queued!.key}/`, '')).filter(entry => !entry.startsWith('write:') || entry.includes('envelope'));
    // The envelope (the capture is complete) lands first, then the upload is scheduled, and only then does the scan's copy go.
    const envelopeAt = entries.findIndex(entry => entry.startsWith('rename:envelope.json.tmp>envelope.json'));
    expect(envelopeAt).toBeGreaterThan(-1);
    expect(entries.slice(envelopeAt)).toEqual(expect.arrayContaining(['after-queued', `discard:${SCAN_A}`]));
    expect(entries.indexOf('after-queued')).toBeGreaterThan(envelopeAt);
    expect(entries.indexOf(`discard:${SCAN_A}`)).toBeGreaterThan(entries.indexOf('after-queued'));
  });

  it('killed between the copy and the queue row: the scan stays, no capture exists, and a second try makes exactly one', async () => {
    const r = pdfRig();
    r.addScan(SCAN_A);
    // The kill lands after the staged copy and before the envelope rename: the capture never becomes complete (the store cleans up or leaves a `.partial`, never an envelope).
    r.capture.failWhen(entry => entry.startsWith('rename:') && entry.includes('envelope.json'));
    const killed = await saveScanAsPdfItem(r.deps(), answerOf(SCAN_A));
    expect(killed.ok).toBe(false);
    expect(r.log.some(entry => entry.startsWith('discard:'))).toBe(false);
    expect(r.log).not.toContain('after-queued');
    expect(r.present.size).toBe(1);
    const afterKill = await r.store.scan();
    expect(afterKill.captures).toHaveLength(0);
    // The restart: nothing re-queues a scan by itself (the sheet owns the choice), and what the scanner left is only swept after a day.
    r.capture.clearFailures();
    const retried = await saveScanAsPdfItem(r.deps(), answerOf(SCAN_A));
    expect(retried.ok).toBe(true);
    const after = await r.store.scan();
    expect(after.captures).toHaveLength(1);
    expect(r.present.size).toBe(0);
  });

  it('killed between the enqueue and the cleanup: one queue item, the scan directory is swept after a day, and a restart replays nothing', async () => {
    const r = pdfRig();
    r.addScan(SCAN_A);
    const outcome = await saveScanAsPdfItem(r.deps({ discardScan: async () => { throw new Error('process killed'); } }), answerOf(SCAN_A));
    expect(outcome.ok).toBe(true);
    expect((await r.store.scan()).captures).toHaveLength(1);
    // What the native discard did not remove is a scan directory with a PDF and no manifest.
    const fs = createFakeScanFs({ [SCAN_A]: scanFiles(2) });
    const attach = createFakeAttach(fs.log);
    const deps = r.deps();
    // The restart pass: the drain and the sweep touch no capture and upload no page.
    expect(await drainPendingScanPages({ fs, attach: attach.attach, now: () => CLOCK })).toMatchObject({ uploaded: 0, waiting: 0 });
    expect(await sweepScans(fs)).toBe(0);
    expect(fs.dirs.has(SCAN_A)).toBe(true);
    expect(deps.created).not.toHaveBeenCalled();
    expect(attach.attach.upload).not.toHaveBeenCalled();
    fs.ages[SCAN_A] = DAY_MS + 1;
    expect(await sweepScans(fs)).toBe(1);
    expect(fs.dirs.has(SCAN_A)).toBe(false);
    expect((await r.store.scan()).captures).toHaveLength(1);
  });

  it('a refused queue copy keeps the scan, schedules nothing and discards nothing', async () => {
    const r = pdfRig();
    r.addScan(SCAN_A);
    const outcome = await saveScanAsPdfItem(r.deps({ createCapture: async () => { throw new CaptureQueueError('too-large', 'x'); } }), answerOf(SCAN_A));
    expect(outcome.ok).toBe(false);
    expect(r.log).not.toContain('after-queued');
    expect(r.log.some(entry => entry.startsWith('discard:'))).toBe(false);
    expect(r.present.size).toBe(1);
  });

  it('a failing upload scheduler never undoes the saved capture', async () => {
    const r = pdfRig();
    r.addScan(SCAN_A);
    const outcome = await saveScanAsPdfItem(r.deps({ afterQueued: () => { throw new Error('WorkManager unavailable'); } }), answerOf(SCAN_A));
    expect(outcome.ok).toBe(true);
    expect((await r.store.scan()).captures).toHaveLength(1);
    expect(r.log).toContain(`discard:${SCAN_A}`);
  });

  it('the same scan delivered twice in a row queues one item (the second finds the scan gone)', async () => {
    const r = pdfRig();
    r.addScan(SCAN_A);
    const first = await saveScanAsPdfItem(r.deps(), answerOf(SCAN_A));
    const second = await saveScanAsPdfItem(r.deps(), answerOf(SCAN_A));
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    expect((await r.store.scan()).captures).toHaveLength(1);
  });

  it('the same scan delivered twice at once (a double tap, a replayed result) queues one item and both callers see the one outcome', async () => {
    const r = pdfRig();
    r.addScan(SCAN_A);
    const deps = r.deps();
    const [a, b] = await Promise.all([saveScanAsPdfItem(deps, answerOf(SCAN_A)), saveScanAsPdfItem(deps, answerOf(SCAN_A))]);
    expect(a).toEqual(b);
    expect(a.ok).toBe(true);
    expect(deps.created).toHaveBeenCalledTimes(1);
    expect((await r.store.scan()).captures).toHaveLength(1);
    expect(r.log.filter(entry => entry === 'after-queued')).toHaveLength(1);
  });

  it('two different scans delivered at once are two items; a failed first delivery can be retried', async () => {
    const r = pdfRig();
    r.addScan(SCAN_A);
    r.addScan(SCAN_B);
    const deps = r.deps();
    const both = await Promise.all([saveScanAsPdfItem(deps, answerOf(SCAN_A)), saveScanAsPdfItem(deps, answerOf(SCAN_B))]);
    expect(both.map(result => result.ok)).toEqual([true, true]);
    expect((await r.store.scan()).captures).toHaveLength(2);
    const flaky = createFakeCaptureFs();
    flaky.addSource(`file:///data/user/0/app/files/savesphere-scan/${SCAN_A}/scan.pdf`, 10);
    let fail = true;
    const retryDeps: NewPdfDeps = { createCapture: async () => { if (fail) throw new CaptureQueueError('file-unreadable', 'x'); return undefined; }, afterQueued: () => undefined, discardScan: async () => undefined, now: () => CLOCK };
    expect((await saveScanAsPdfItem(retryDeps, answerOf(SCAN_A))).ok).toBe(false);
    fail = false;
    expect((await saveScanAsPdfItem(retryDeps, answerOf(SCAN_A))).ok).toBe(true);
  });
});

// ---- scan -> Add to this note (pending.json and the attach path) ----------------------------------------------------------------------------------------

function noteRig(pages = 2, behave?: (file: string, attempt: number) => PageBehaviour, ids: readonly string[] = [SCAN_A]) {
  const log: string[] = [];
  const fs = createFakeScanFs(Object.fromEntries(ids.map(id => [id, scanFiles(pages)])), log);
  const hub = createFakeAttach(log, behave);
  const place = vi.fn((placed: readonly { sha256: string; alt: string }[]) => { log.push(`place:${placed.length}`); return true; });
  let clock = CLOCK;
  const deps: NotePagesDeps = { fs, attach: hub.attach, place, now: () => clock };
  const drain = (attach = hub.attach) => drainPendingScanPages({ fs, attach, now: () => clock });
  return { fs, log, hub, place, deps, drain, tick: (ms: number) => { clock += ms; } };
}
const stateOf = (fs: ReturnType<typeof createFakeScanFs>, id: string): string[] => parseManifest(fs.dirs.get(id)?.get('pending.json') ?? null)?.pages.map(page => page.state) ?? [];

describe('scan result -> Add to this note (pending images)', () => {
  it('records first, places, then uploads page by page: the manifest is rewritten before a page file goes and a file goes only after the Hub took the page', async () => {
    const r = noteRig(2);
    const outcome = await addScanToNote(r.deps, NOTE, answerOf(SCAN_A, 2));
    expect(outcome).toMatchObject({ ok: true, pending: 0 });
    expect(r.place).toHaveBeenCalledWith([{ sha256: pageSha(1), alt: 'Scanned page 1' }, { sha256: pageSha(2), alt: 'Scanned page 2' }]);
    expect(r.log).toEqual([
      `write:${SCAN_A}`, 'place:2',
      'upload:page-001.jpg', 'attach:page-001.jpg', `write:${SCAN_A}`, `remove-file:${SCAN_A}/page-001.jpg`,
      'upload:page-002.jpg', 'attach:page-002.jpg', `write:${SCAN_A}`, `remove-file:${SCAN_A}/page-002.jpg`,
      `remove-scan:${SCAN_A}`,
    ]);
    expect(r.fs.dirs.has(SCAN_A)).toBe(false);
    expect(r.hub.attach.addAttachment).toHaveBeenCalledWith(NOTE, expect.objectContaining({ mediaType: 'image/jpeg', role: 'attachment', name: expect.stringMatching(/page [12]\.jpg$/) }));
  });

  it('nothing is deleted before the Hub took the page: an upload that fails keeps the file and the record', async () => {
    const r = noteRig(1, () => 'transient');
    await addScanToNote(r.deps, NOTE, answerOf(SCAN_A, 1));
    expect(r.log.filter(entry => entry.startsWith('remove-'))).toEqual([]);
    expect(pagesOf(r.fs, SCAN_A)).toEqual(['page-001.jpg']);
    expect(stateOf(r.fs, SCAN_A)).toEqual(['waiting']);
  });

  it('killed between copy and record: no manifest, so nothing uploads and nothing is placed; the sweep clears it after a day', async () => {
    const r = noteRig(2);
    expect(await r.drain()).toMatchObject({ uploaded: 0, waiting: 0, refused: 0 });
    expect(r.hub.attach.upload).not.toHaveBeenCalled();
    expect(r.place).not.toHaveBeenCalled();
    expect(await sweepScans(r.fs)).toBe(0);
    r.fs.ages[SCAN_A] = DAY_MS + 1;
    expect(await sweepScans(r.fs)).toBe(1);
    expect(r.fs.dirs.has(SCAN_A)).toBe(false);
  });

  it('killed between the record and the placing: the recorded pages still upload on the next pass, once each', async () => {
    const r = noteRig(2);
    const killed = vi.fn(() => { throw new Error('process killed'); });
    await expect(addScanToNote({ ...r.deps, place: killed }, NOTE, answerOf(SCAN_A, 2))).rejects.toThrow('process killed');
    expect(stateOf(r.fs, SCAN_A)).toEqual(['waiting', 'waiting']);
    expect(await countWaitingScanPages(r.fs)).toBe(2);
    expect(await r.drain()).toMatchObject({ uploaded: 2, waiting: 0 });
    expect(r.hub.uploadedFiles()).toEqual(['page-001.jpg', 'page-002.jpg']);
    expect(r.fs.dirs.has(SCAN_A)).toBe(false);
  });

  it('the note is not open: nothing is placed, the record is withdrawn and the pages are not uploaded behind the owner\'s back', async () => {
    const r = noteRig(2);
    const result = await addScanToNote({ ...r.deps, place: () => false }, NOTE, answerOf(SCAN_A, 2));
    expect(result.ok).toBe(false);
    expect(r.fs.dirs.get(SCAN_A)!.has('pending.json')).toBe(false);
    expect(r.hub.attach.upload).not.toHaveBeenCalled();
    expect(await r.drain()).toMatchObject({ uploaded: 0 });
    // The scan can be delivered again (to this note or as a PDF): the withdrawn record does not block it.
    expect((await addScanToNote(r.deps, NOTE, answerOf(SCAN_A, 2))).ok).toBe(true);
    expect(r.place).toHaveBeenCalledTimes(1);
  });

  it('killed after the Hub took a page but before its file was removed: the restart never uploads that page again', async () => {
    const r = noteRig(2);
    r.fs.failOnce(entry => entry.startsWith('remove-file:'));
    await addScanToNote(r.deps, NOTE, answerOf(SCAN_A, 2));
    // The failed removal is not fatal and the manifest said `uploaded` first, so the leftover file is never read again.
    expect(r.hub.attempts.get('page-001.jpg')).toBe(1);
    expect(r.hub.attempts.get('page-002.jpg')).toBe(1);
    expect(await r.drain()).toMatchObject({ uploaded: 0 });
    expect(r.hub.attach.addAttachment).toHaveBeenCalledTimes(2);
  });

  it('killed after the Hub took a page and the file went, but the manifest write was lost: the restart marks it done instead of uploading a missing file', async () => {
    const r = noteRig(2, (file, attempt) => (file === 'page-002.jpg' && attempt === 1 ? 'transient' : 'ok'));
    let writes = 0;
    r.fs.failOnce(entry => entry.startsWith('write:') && ++writes === 2);
    const first = await addScanToNote(r.deps, NOTE, answerOf(SCAN_A, 2));
    expect(first).toMatchObject({ ok: true, pending: 1 });
    // The record still says `waiting` for page 1 but its file is gone.
    expect(stateOf(r.fs, SCAN_A)).toEqual(['waiting', 'waiting']);
    expect(pagesOf(r.fs, SCAN_A)).toEqual(['page-002.jpg']);
    const result = await r.drain();
    expect(result).toMatchObject({ uploaded: 1, waiting: 0 });
    expect(r.hub.attempts.get('page-001.jpg')).toBe(1);
    expect(r.hub.uploadedFiles()).toEqual(['page-001.jpg', 'page-002.jpg']);
    expect(r.fs.dirs.has(SCAN_A)).toBe(false);
  });

  it('the same scan delivered twice (in a row, or at once) places and queues its pages once', async () => {
    const offline = noteRig(2, () => 'transient');
    const a = await addScanToNote(offline.deps, NOTE, answerOf(SCAN_A, 2));
    const b = await addScanToNote(offline.deps, NOTE, answerOf(SCAN_A, 2));
    expect(a).toMatchObject({ ok: true, pending: 2 });
    expect(b).toMatchObject({ ok: true, pending: 2 });
    expect(offline.place).toHaveBeenCalledTimes(1);
    expect(stateOf(offline.fs, SCAN_A)).toEqual(['waiting', 'waiting']);

    const online = noteRig(2);
    const [x, y] = await Promise.all([addScanToNote(online.deps, NOTE, answerOf(SCAN_A, 2)), addScanToNote(online.deps, NOTE, answerOf(SCAN_A, 2))]);
    expect(x).toEqual(y);
    expect(online.place).toHaveBeenCalledTimes(1);
    expect(online.hub.attach.addAttachment).toHaveBeenCalledTimes(2);
    // Delivered again after the pages went: the files are gone, so there is nothing to place and nothing is attached again.
    const late = await addScanToNote(online.deps, NOTE, answerOf(SCAN_A, 2));
    expect(late.ok).toBe(false);
    expect(online.place).toHaveBeenCalledTimes(1);
    expect(online.hub.attach.addAttachment).toHaveBeenCalledTimes(2);
  });

  it('offline then online: the pages stay recorded on the phone, a later pass finishes them in order and removes the directory', async () => {
    let online = false;
    const r = noteRig(3, () => (online ? 'ok' : 'transient'));
    const first = await addScanToNote(r.deps, NOTE, answerOf(SCAN_A, 3));
    expect(first).toMatchObject({ ok: true, pending: 3 });
    expect(first.message).toContain('waiting on this phone');
    expect(r.place).toHaveBeenCalledTimes(1);
    expect(r.hub.attach.upload).toHaveBeenCalledTimes(1);
    expect(pagesOf(r.fs, SCAN_A)).toEqual(['page-001.jpg', 'page-002.jpg', 'page-003.jpg']);
    expect(await countWaitingScanPages(r.fs)).toBe(3);
    // Still offline on another pass (a note open, a sync): nothing is lost and nothing is swept.
    expect(await r.drain()).toMatchObject({ uploaded: 0, waiting: 3, notConnected: false });
    r.fs.ages[SCAN_A] = 30 * DAY_MS;
    expect(await sweepScans(r.fs)).toBe(0);
    online = true;
    expect(await r.drain()).toMatchObject({ uploaded: 3, waiting: 0, refused: 0 });
    expect(r.hub.uploadedFiles()).toEqual(['page-001.jpg', 'page-002.jpg', 'page-003.jpg']);
    expect(r.fs.dirs.has(SCAN_A)).toBe(false);
    expect(await countWaitingScanPages(r.fs)).toBe(0);
  });

  it('a phone that is not paired tries one upload per pass and reports it', async () => {
    const r = noteRig(2, () => 'not-enrolled');
    await addScanToNote(r.deps, NOTE, answerOf(SCAN_A, 2));
    expect(r.hub.attach.upload).toHaveBeenCalledTimes(1);
    expect(await r.drain()).toMatchObject({ uploaded: 0, waiting: 2, notConnected: true });
    expect(r.hub.attach.upload).toHaveBeenCalledTimes(2);
  });
});

// ---- partial failure, refusal, restart ------------------------------------------------------------------------------------------------------------------

describe('partial upload failure and refusal', () => {
  it('page 2 of 3 fails transiently: page 1 went once, pages 2 and 3 wait, and no restart uploads page 1 again', async () => {
    const r = noteRig(3, (file, attempt) => (file === 'page-002.jpg' && attempt === 1 ? 'transient' : 'ok'));
    const first = await addScanToNote(r.deps, NOTE, answerOf(SCAN_A, 3));
    expect(first).toMatchObject({ ok: true, pending: 2 });
    expect(r.hub.attempts.get('page-001.jpg')).toBe(1);
    expect(r.hub.attempts.get('page-002.jpg')).toBe(1);
    // The failure ends the pass: page 3 was not even tried.
    expect(r.hub.attempts.has('page-003.jpg')).toBe(false);
    expect(stateOf(r.fs, SCAN_A)).toEqual(['uploaded', 'waiting', 'waiting']);
    expect(pagesOf(r.fs, SCAN_A)).toEqual(['page-002.jpg', 'page-003.jpg']);
    // Restart: the record on disk is all the new process knows.
    const result = await r.drain();
    expect(result).toMatchObject({ uploaded: 2, waiting: 0, refused: 0 });
    expect(r.hub.attempts.get('page-001.jpg')).toBe(1);
    expect(r.hub.attempts.get('page-002.jpg')).toBe(2);
    expect(r.hub.attempts.get('page-003.jpg')).toBe(1);
    expect(r.hub.uploadedFiles()).toEqual(['page-001.jpg', 'page-002.jpg', 'page-003.jpg']);
    expect(r.fs.dirs.has(SCAN_A)).toBe(false);
  });

  it('the attachment call failing after the upload keeps the page waiting and every later page unattempted', async () => {
    const r = noteRig(3);
    r.hub.attach.addAttachment.mockImplementationOnce(async () => { throw Object.assign(new Error('offline'), { code: 'unavailable' }); });
    const first = await addScanToNote(r.deps, NOTE, answerOf(SCAN_A, 3));
    expect(first).toMatchObject({ ok: true, pending: 3 });
    expect(r.hub.attach.upload).toHaveBeenCalledTimes(1);
    expect(stateOf(r.fs, SCAN_A)).toEqual(['waiting', 'waiting', 'waiting']);
  });

  it('the Hub refusing page 2 of 3 (4xx) marks it refused, never retries it by itself, lets the others proceed and is never swept as complete', async () => {
    const r = noteRig(3, file => (file === 'page-002.jpg' ? 'refused' : 'ok'));
    const first = await addScanToNote(r.deps, NOTE, answerOf(SCAN_A, 3));
    expect(first).toMatchObject({ ok: true, pending: 0 });
    expect(first.message).toContain('did not accept one page');
    expect(stateOf(r.fs, SCAN_A)).toEqual(['uploaded', 'refused', 'uploaded']);
    expect(r.hub.uploadedFiles()).toEqual(['page-001.jpg', 'page-003.jpg']);
    // Later passes (note open, sync, resume) and the sweep, even a month on, leave the refused page and its record alone.
    for (let pass = 0; pass < 3; pass += 1) expect(await r.drain()).toMatchObject({ uploaded: 0, waiting: 0, refused: 1 });
    r.fs.ages[SCAN_A] = 30 * DAY_MS;
    expect(await sweepScans(r.fs)).toBe(0);
    expect(r.hub.attempts.get('page-002.jpg')).toBe(1);
    expect(pagesOf(r.fs, SCAN_A)).toEqual(['page-002.jpg']);
    expect(await countWaitingScanPages(r.fs)).toBe(0);
  });

  it('every refusal status the Hub uses for "no" is final, and a transient one is not', async () => {
    for (const status of [400, 401, 403, 404, 413, 415, 422]) {
      const fs = createFakeScanFs({ [SCAN_A]: scanFiles(1) });
      const upload = vi.fn(async () => { throw Object.assign(new Error('no'), { status }); });
      await addScanToNote({ fs, attach: { upload, addAttachment: vi.fn() }, place: () => true, now: () => CLOCK }, NOTE, answerOf(SCAN_A, 1));
      expect(stateOf(fs, SCAN_A)).toEqual(['refused']);
    }
    for (const status of [429, 500, 502, 503, 504]) {
      const fs = createFakeScanFs({ [SCAN_A]: scanFiles(1) });
      const upload = vi.fn(async () => { throw Object.assign(new Error('later'), { status }); });
      await addScanToNote({ fs, attach: { upload, addAttachment: vi.fn() }, place: () => true, now: () => CLOCK }, NOTE, answerOf(SCAN_A, 1));
      expect(stateOf(fs, SCAN_A)).toEqual(['waiting']);
    }
  });

  it('sweeps only after 24 hours and only scans with no recorded pages: waiting, refused and finished records each behave', async () => {
    const log: string[] = [];
    const fs = createFakeScanFs({ [SCAN_A]: scanFiles(2), [SCAN_B]: scanFiles(2) }, log);
    fs.ages[SCAN_A] = DAY_MS;
    fs.ages[SCAN_B] = DAY_MS + 1;
    // Exactly a day is not "more than a day".
    expect(await sweepScans(fs)).toBe(1);
    expect([...fs.dirs.keys()]).toEqual([SCAN_A]);
    const r = noteRig(2, () => 'refused', [SCAN_A, SCAN_B]);
    await addScanToNote(r.deps, NOTE, answerOf(SCAN_A, 2));
    r.fs.ages[SCAN_A] = 90 * DAY_MS;
    expect(await sweepScans(r.fs)).toBe(0);
    expect(r.fs.dirs.has(SCAN_A)).toBe(true);
    // B was never recorded and is old: only B goes.
    r.fs.ages[SCAN_B] = 2 * DAY_MS;
    expect(await sweepScans(r.fs)).toBe(1);
    expect([...r.fs.dirs.keys()]).toEqual([SCAN_A]);
  });
});

describe('restart replay is idempotent', () => {
  it('running the resume pass twice, or three times at once, leaves the same final state and attaches each page once', async () => {
    const r = noteRig(3, undefined, [SCAN_A]);
    r.hub.attach.upload.mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'unavailable' }));
    await addScanToNote(r.deps, NOTE, answerOf(SCAN_A, 3));
    expect(stateOf(r.fs, SCAN_A)).toEqual(['waiting', 'waiting', 'waiting']);
    const results = await Promise.all([r.drain(), r.drain(), r.drain()]);
    expect(results.map(result => result.uploaded).sort()).toEqual([0, 0, 3]);
    expect(await r.drain()).toMatchObject({ uploaded: 0, waiting: 0 });
    expect(await sweepScans(r.fs)).toBe(0);
    expect(r.hub.uploadedFiles()).toEqual(['page-001.jpg', 'page-002.jpg', 'page-003.jpg']);
    expect(r.hub.attach.addAttachment).toHaveBeenCalledTimes(3);
    expect(r.fs.dirs.size).toBe(0);
  });

  it('a resume pass interleaved with new scans gives the same end state as running them one after the other', async () => {
    const run = async (interleaved: boolean) => {
      const r = noteRig(2, undefined, [SCAN_A, SCAN_B]);
      r.hub.attach.upload.mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'unavailable' }));
      // Scan A was added while offline; scan B is being added while a resume pass runs.
      await addScanToNote(r.deps, NOTE, answerOf(SCAN_A, 2));
      if (interleaved) await Promise.all([r.drain(), addScanToNote(r.deps, NOTE, answerOf(SCAN_B, 2)), r.drain()]);
      else { await r.drain(); await addScanToNote(r.deps, NOTE, answerOf(SCAN_B, 2)); await r.drain(); }
      return { files: [...r.hub.uploadedFiles()].sort(), places: r.place.mock.calls.length, dirs: [...r.fs.dirs.keys()], attaches: r.hub.attach.addAttachment.mock.calls.length };
    };
    const serial = await run(false);
    const mixed = await run(true);
    expect(mixed).toEqual(serial);
    expect(mixed).toEqual({ files: ['page-001.jpg', 'page-001.jpg', 'page-002.jpg', 'page-002.jpg'], places: 2, dirs: [], attaches: 4 });
  });

  it('a pass that throws in the port leaves the record intact for the next one', async () => {
    const r = noteRig(2);
    r.hub.attach.upload.mockImplementationOnce(async () => { throw new TypeError('boom'); });
    expect(await addScanToNote(r.deps, NOTE, answerOf(SCAN_A, 2))).toMatchObject({ ok: true, pending: 2 });
    expect(await r.drain()).toMatchObject({ uploaded: 2 });
    expect(r.fs.dirs.has(SCAN_A)).toBe(false);
  });
});
