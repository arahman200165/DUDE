import { describe, expect, it, vi } from 'vitest';
import { CaptureQueueError } from '../capture/store';
import { addScanToNote, countWaitingScanPages, drainPendingScanPages, saveScanAsPdfItem, sweepScans, SCAN_PDF_QUEUED, type NotePagesDeps } from './destinations';
import type { ScanAnswer } from './model';
import { parseManifest, type ScanFs } from './pending';

const ID = '0123456789abcdef0123456789abcdef';
const ID2 = 'fedcba9876543210fedcba9876543210';
const NOTE = 'note-0123456789';
const ascii = (t: string): number[] => [...t].map(c => c.charCodeAt(0));
/** A tiny valid JPEG header: SOI, an SOF0 frame of 640 x 480. */
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0x01, 0xe0, 0x02, 0x80, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
const answer = (id = ID, pages = 2): ScanAnswer => ({ status: 'ok', reason: null, scanId: id, pages: Array.from({ length: pages }, (_, i) => `/data/files/savesphere-scan/${id}/page-00${i + 1}.jpg`), pdf: `/data/files/savesphere-scan/${id}/scan.pdf` });

function fakeFs(initial: Record<string, Record<string, string>> = {}, ages: Record<string, number> = {}) {
  const dirs = new Map(Object.entries(initial).map(([id, files]) => [id, new Map(Object.entries(files))]));
  const fs: ScanFs & { dirs: typeof dirs } = {
    dirs,
    list: async () => [...dirs.keys()],
    readManifest: async id => dirs.get(id)?.get('pending.json') ?? null,
    writeManifest: async (id, text) => { dirs.get(id)?.set('pending.json', text); },
    removeScan: async id => { dirs.delete(id); },
    removeFile: async (id, file) => { dirs.get(id)?.delete(file); },
    ageMs: async id => ages[id] ?? 0,
    uriOf: async (id, file) => `file:///data/files/savesphere-scan/${id}/${file}`,
    size: async uri => { const [, id, file] = /scan\/([0-9a-f]{32})\/(.+)$/.exec(uri) ?? []; return dirs.get(id!)?.has(file!) ? 1234 : null; },
    head: async () => JPEG,
    sha256: async uri => (uri.endsWith('page-001.jpg') ? 'a1'.repeat(32) : 'b2'.repeat(32)),
  };
  return fs;
}
const scanDir = () => ({ 'page-001.jpg': 'x', 'page-002.jpg': 'x', 'scan.pdf': 'x' });
const okAttach = () => ({
  upload: vi.fn(async () => ({ uploadId: 'up' })),
  addAttachment: vi.fn(async (_item: string, body: { name: string }) => ({ sha256: 'z', name: body.name })),
});

describe('New PDF item', () => {
  const deps = (over: Record<string, unknown> = {}) => ({ createCapture: vi.fn(async () => undefined), afterQueued: vi.fn(), discardScan: vi.fn(async () => undefined), now: () => Date.UTC(2026, 11, 11, 12, 0), ...over });
  it('hands the PDF to the capture queue, schedules the upload and only then deletes the scan', async () => {
    const calls: string[] = [];
    const d = deps({ createCapture: vi.fn(async () => { calls.push('create'); }), afterQueued: vi.fn(() => { calls.push('after'); }), discardScan: vi.fn(async () => { calls.push('discard'); }) });
    expect(await saveScanAsPdfItem(d, answer())).toEqual({ ok: true, message: SCAN_PDF_QUEUED });
    expect(calls).toEqual(['create', 'after', 'discard']);
    const draft = d.createCapture.mock.calls[0]![0] as { files: { sourceUri: string; mime: string; name: string }[] };
    expect(draft.files).toEqual([{ sourceUri: `file:///data/files/savesphere-scan/${ID}/scan.pdf`, name: expect.stringMatching(/^Scan \d{4}-\d\d-\d\d \d\d\.\d\d\.pdf$/), mime: 'application/pdf' }]);
  });
  it('keeps the scan when the queue refuses it, and says why', async () => {
    const d = deps({ createCapture: vi.fn(async () => { throw new CaptureQueueError('file-unreadable', 'x'); }) });
    const result = await saveScanAsPdfItem(d, answer());
    expect(result.ok).toBe(false);
    expect(result.message).toContain('could not be copied');
    expect(d.discardScan).not.toHaveBeenCalled();
    expect(d.afterQueued).not.toHaveBeenCalled();
  });
  it('refuses a scan with no PDF', async () => { expect((await saveScanAsPdfItem(deps(), { ...answer(), pdf: null })).ok).toBe(false); });
});

describe('Add to this note', () => {
  const rig = (over: Partial<NotePagesDeps> = {}, files = { [ID]: scanDir() }) => {
    const fs = fakeFs(files);
    const attach = okAttach();
    const place = vi.fn(() => true);
    const deps: NotePagesDeps = { fs, attach, place, now: () => 1_000, ...over };
    return { fs, attach, place, deps };
  };
  it('places every page at once and uploads them online, then removes the scan', async () => {
    const r = rig();
    const result = await addScanToNote(r.deps, NOTE, answer());
    expect(result).toMatchObject({ ok: true, pending: 0, message: '2 pages added to the note.' });
    expect(r.place).toHaveBeenCalledWith([{ sha256: 'a1'.repeat(32), alt: 'Scanned page 1' }, { sha256: 'b2'.repeat(32), alt: 'Scanned page 2' }]);
    expect(r.attach.addAttachment).toHaveBeenCalledTimes(2);
    expect(r.attach.addAttachment).toHaveBeenCalledWith(NOTE, expect.objectContaining({ mediaType: 'image/jpeg', role: 'attachment' }));
    expect(r.fs.dirs.has(ID)).toBe(false);
  });
  it('offline: the pages are placed as pending images and stay recorded on the phone', async () => {
    const offline = { upload: vi.fn(async () => { throw Object.assign(new Error('offline'), { code: 'unavailable' }); }), addAttachment: vi.fn() };
    const r = rig({ attach: offline });
    const result = await addScanToNote(r.deps, NOTE, answer());
    expect(result).toMatchObject({ ok: true, pending: 2 });
    expect(result.message).toContain('waiting on this phone');
    expect(r.place).toHaveBeenCalledTimes(1);
    const manifest = parseManifest(r.fs.dirs.get(ID)!.get('pending.json') ?? null)!;
    expect(manifest.itemId).toBe(NOTE);
    expect(manifest.pages.map(p => p.state)).toEqual(['waiting', 'waiting']);
    expect(r.fs.dirs.get(ID)!.has('page-001.jpg')).toBe(true);
    expect(await countWaitingScanPages(r.fs)).toBe(2);
    // A later pass with a reachable Hub finishes them and clears the scan.
    const later = okAttach();
    expect(await drainPendingScanPages({ fs: r.fs, attach: later, now: () => 2 })).toMatchObject({ uploaded: 2, waiting: 0 });
    expect(r.fs.dirs.has(ID)).toBe(false);
  });
  it('places nothing and keeps the scan when the note is not open for editing', async () => {
    const r = rig({ place: vi.fn(() => false) });
    const result = await addScanToNote(r.deps, NOTE, answer());
    expect(result.ok).toBe(false);
    expect(r.attach.upload).not.toHaveBeenCalled();
    expect(r.fs.dirs.get(ID)!.has('pending.json')).toBe(false);
    expect(r.fs.dirs.get(ID)!.has('page-001.jpg')).toBe(true);
  });
  it('refuses the whole add, placing nothing, when a page is not a valid image', async () => {
    const fs = fakeFs({ [ID]: scanDir() });
    fs.head = async () => new Uint8Array(ascii('<svg xmlns="x"/>'));
    const r = rig({ fs });
    const result = await addScanToNote(r.deps, NOTE, answer());
    expect(result.ok).toBe(false);
    expect(r.place).not.toHaveBeenCalled();
  });
  it('refuses a page missing on disk and an answer with no pages', async () => {
    const r = rig({}, { [ID]: { 'page-001.jpg': 'x', 'scan.pdf': 'x' } });
    expect((await addScanToNote(r.deps, NOTE, answer())).ok).toBe(false);
    expect((await addScanToNote(r.deps, NOTE, { ...answer(), pages: [] })).ok).toBe(false);
  });
  it('marks a page the Hub refuses and never retries it by itself', async () => {
    const refusing = { upload: vi.fn(async () => { throw Object.assign(new Error('no'), { status: 403 }); }), addAttachment: vi.fn() };
    const r = rig({ attach: refusing });
    const result = await addScanToNote(r.deps, NOTE, answer(ID, 1));
    expect(result).toMatchObject({ ok: true });
    expect(result.message).toContain('did not accept');
    expect(parseManifest(r.fs.dirs.get(ID)!.get('pending.json') ?? null)!.pages[0]!.state).toBe('refused');
    const again = okAttach();
    await drainPendingScanPages({ fs: r.fs, attach: again, now: () => 3 });
    expect(again.upload).not.toHaveBeenCalled();
    expect(r.fs.dirs.has(ID)).toBe(true);
  });
  it('a not-enrolled phone tries nothing further and reports it', async () => {
    const attach = { upload: vi.fn(async () => { throw Object.assign(new Error('x'), { code: 'not-enrolled' }); }), addAttachment: vi.fn() };
    const r = rig({ attach });
    await addScanToNote(r.deps, NOTE, answer());
    expect(attach.upload).toHaveBeenCalledTimes(1);
    const result = await drainPendingScanPages({ fs: r.fs, attach, now: () => 4 });
    expect(result).toMatchObject({ uploaded: 0, notConnected: true, waiting: 2 });
    expect(attach.upload).toHaveBeenCalledTimes(2);
  });
});

describe('sweepScans', () => {
  it('removes old unrecorded scans and finished ones, and keeps young and waiting ones', async () => {
    const done = JSON.stringify({ version: 1, itemId: NOTE, createdAt: 1, pages: [{ file: 'page-001.jpg', name: 'a.jpg', size: 5, sha256: 'ab'.repeat(32), alt: 'x', state: 'uploaded' }] });
    const waiting = JSON.stringify({ version: 1, itemId: NOTE, createdAt: 1, pages: [{ file: 'page-001.jpg', name: 'a.jpg', size: 5, sha256: 'ab'.repeat(32), alt: 'x', state: 'waiting' }] });
    const fs = fakeFs({ [ID]: { 'scan.pdf': 'x' }, [ID2]: { 'pending.json': waiting }, aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: { 'pending.json': done }, bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb: { 'scan.pdf': 'x' } },
      { [ID]: 3 * 86_400_000, [ID2]: 9 * 86_400_000, aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: 0, bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb: 1000 });
    expect(await sweepScans(fs)).toBe(2);
    expect([...fs.dirs.keys()].sort()).toEqual([ID2, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'].sort());
  });
});
