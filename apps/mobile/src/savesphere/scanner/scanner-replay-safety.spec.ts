import { afterEach, describe, expect, it, vi } from 'vitest';
import { addScanToNote, countWaitingScanPages, drainPendingScanPages, sweepScans } from './destinations';
import {
  CHECKING, SCAN_FIRST_USE_HINT, SCAN_NOT_IN_BUILD_LINE, SCAN_NO_PLAY_SERVICES_LINE, availabilityOf, parseScanAnswer, planScanSheet, reduceSheet, scanControls, scanProblem,
  type ScanAnswer, type ScanAvailability, type ScanOrigin, type SheetState,
} from './model';
import { PENDING_VERSION, parseManifest, serializeManifest, type PendingManifest } from './pending';
import { DAY_MS, NOTE, SCAN_A, SCAN_B, SCAN_C, answerOf, createFakeAttach, useSpies, createFakeScanFs, scanFiles } from './scanner-replay.testing';

useSpies(vi.fn);

/**
 * The Milestone 982 scanner replay matrix, part two (32-SS4 Track B gate, PD-228): what a damaged, truncated or hostile `pending.json` can and cannot make the scanner do, the sweep's reach, the
 * no-Play-services visibility logic with the destinations each entry point offers, the native adapter's availability states and the production `resumeScanPages` over mocked ports. Deterministic, no timers.
 */

const waitingPage = { file: 'page-001.jpg', name: 'a.jpg', size: 10, sha256: 'ab'.repeat(32), alt: 'Scanned page 1', state: 'waiting' } as const;
const good = (over: Partial<PendingManifest> = {}): PendingManifest => ({ version: PENDING_VERSION, itemId: NOTE, createdAt: 5, pages: [waitingPage], ...over });
const withPage = (over: Record<string, unknown>): string => JSON.stringify({ ...good(), pages: [{ ...waitingPage, ...over }] });
const manyPages = (count: number): string => JSON.stringify({ ...good(), pages: Array.from({ length: count }, (_, i) => ({ ...waitingPage, file: `page-${String(i + 1).padStart(3, '0')}.jpg` })) });

// ---- hostile and corrupt pending.json -----------------------------------------------------------------------------------------------------------------

const HOSTILE: readonly [string, string | null][] = [
  ['empty', ''],
  ['truncated in the middle of a page', serializeManifest(good()).slice(0, 80)],
  ['truncated before the closing brace', serializeManifest(good()).slice(0, -1)],
  ['a JSON array', '[]'],
  ['a JSON string', '"pending"'],
  ['null', 'null'],
  ['trailing garbage', `${serializeManifest(good())}}}`],
  ['a wrong version', JSON.stringify({ ...good(), version: 2 })],
  ['a string version', JSON.stringify({ ...good(), version: '1' })],
  ['a numeric item id', JSON.stringify({ ...good(), itemId: 12345678 })],
  ['an item id with a slash', JSON.stringify({ ...good(), itemId: '../../etc/passwd' })],
  ['a short item id', JSON.stringify({ ...good(), itemId: 'abc' })],
  ['a string created time', JSON.stringify({ ...good(), createdAt: 'yesterday' })],
  ['pages that is not a list', JSON.stringify({ ...good(), pages: { 0: waitingPage } })],
  ['no pages', JSON.stringify({ ...good(), pages: [] })],
  ['a null page', JSON.stringify({ ...good(), pages: [null] })],
  ['a page that is a string', JSON.stringify({ ...good(), pages: ['page-001.jpg'] })],
  ['a parent-directory file name', withPage({ file: '../page-001.jpg' })],
  ['a nested file name', withPage({ file: 'sub/page-001.jpg' })],
  ['an absolute file name', withPage({ file: '/data/user/0/app/files/page-001.jpg' })],
  ['a Windows separator file name', withPage({ file: '..\\page-001.jpg' })],
  ['a traversal after the name', withPage({ file: 'page-001.jpg/../../x' })],
  ['the PDF as a page', withPage({ file: 'scan.pdf' })],
  ['the manifest itself as a page', withPage({ file: 'pending.json' })],
  ['a wrong extension', withPage({ file: 'page-001.png' })],
  ['an upper-case name', withPage({ file: 'PAGE-001.JPG' })],
  ['a four digit page', withPage({ file: 'page-0001.jpg' })],
  ['a number as file', withPage({ file: 1 })],
  ['an empty name', withPage({ name: '' })],
  ['a 256 character name', withPage({ name: 'n'.repeat(256) })],
  ['a numeric name', withPage({ name: 7 })],
  ['a zero size', withPage({ size: 0 })],
  ['a negative size', withPage({ size: -5 })],
  ['a fractional size', withPage({ size: 1.5 })],
  ['an unsafe integer size', withPage({ size: 2 ** 60 })],
  ['a string size', withPage({ size: '10' })],
  ['a short hash', withPage({ sha256: 'ab'.repeat(31) })],
  ['an upper-case hash', withPage({ sha256: 'AB'.repeat(32) })],
  ['a non-hex hash', withPage({ sha256: 'zz'.repeat(32) })],
  ['an over-long alt', withPage({ alt: 'a'.repeat(201) })],
  ['an unknown state', withPage({ state: 'done' })],
  ['a missing state', withPage({ state: undefined })],
  ['21 pages', manyPages(21)],
  ['1,000 pages', manyPages(1000)],
  ['the same page twice', JSON.stringify({ ...good(), pages: [waitingPage, waitingPage] })],
  ['a manifest over 256 KiB', JSON.stringify({ ...good(), padding: 'x'.repeat(256 * 1024) })],
  ['no text at all', null],
];

describe('a damaged or hostile pending.json (parse)', () => {
  it.each(HOSTILE)('is refused: %s', (_name, text) => { expect(parseManifest(text)).toBeNull(); });

  it('accepts exactly 20 pages and drops fields it does not know', () => {
    expect(parseManifest(manyPages(20))?.pages).toHaveLength(20);
    const parsed = parseManifest(JSON.stringify({ ...good(), command: 'rm -rf /', pages: [{ ...waitingPage, path: '/etc/passwd' }] }));
    expect(parsed).toEqual(good());
    expect(JSON.stringify(parsed)).not.toContain('passwd');
  });
});

describe('a hostile pending.json never directs an upload or a deletion', () => {
  it.each(HOSTILE.filter(([, text]) => text !== null))('is skipped by the drain, the count and a young sweep: %s', async (_name, text) => {
    const log: string[] = [];
    const fs = createFakeScanFs({ [SCAN_A]: { ...scanFiles(2), 'pending.json': text! } }, log);
    const hub = createFakeAttach(log);
    const outside = createFakeScanFs({ [SCAN_B]: scanFiles(1) });
    expect(await drainPendingScanPages({ fs, attach: hub.attach, now: () => 1 })).toMatchObject({ uploaded: 0, waiting: 0, refused: 0 });
    expect(hub.attach.upload).not.toHaveBeenCalled();
    expect(await countWaitingScanPages(fs)).toBe(0);
    expect(await sweepScans(fs)).toBe(0);
    expect(log).toEqual([]);
    expect(fs.dirs.has(SCAN_A)).toBe(true);
    expect(outside.dirs.has(SCAN_B)).toBe(true);
  });

  it('an unreadable scan is only ever removed as the abandoned directory it is, after a day, and nothing else goes', async () => {
    const log: string[] = [];
    const fs = createFakeScanFs({ [SCAN_A]: { ...scanFiles(2), 'pending.json': '{"version":1,' }, [SCAN_B]: scanFiles(2) }, log);
    fs.ages[SCAN_A] = DAY_MS + 5;
    fs.ages[SCAN_B] = 1000;
    expect(await sweepScans(fs)).toBe(1);
    expect(log).toEqual([`remove-scan:${SCAN_A}`]);
    expect([...fs.dirs.keys()]).toEqual([SCAN_B]);
  });

  it('names that are not scan IDs (traversal, wrong case, wrong length) are never read, uploaded or removed, even when they look old', async () => {
    const log: string[] = [];
    const fs = createFakeScanFs({ [SCAN_A]: scanFiles(1) }, log);
    const hostileNames = ['..', '.', '../outside', '../../data/user/0', 'a/b', SCAN_A.toUpperCase(), SCAN_A.slice(1), `${SCAN_A}0`, `${SCAN_A}/../${SCAN_B}`, '', 'scan.pdf', ' '.repeat(32)];
    fs.extraNames.push(...hostileNames);
    const read = vi.spyOn(fs, 'readManifest');
    const age = vi.spyOn(fs, 'ageMs');
    const hub = createFakeAttach(log);
    for (const name of [SCAN_A, ...hostileNames]) fs.ages[name] = 365 * DAY_MS;
    expect(await countWaitingScanPages(fs)).toBe(0);
    await drainPendingScanPages({ fs, attach: hub.attach, now: () => 1 });
    for (const name of hostileNames) await drainPendingScanPages({ fs, attach: hub.attach, now: () => 1 }, name);
    expect(await sweepScans(fs)).toBe(1);
    // Only the real scan was looked at, and only it went.
    expect(new Set(read.mock.calls.map(call => call[0]))).toEqual(new Set([SCAN_A]));
    expect(new Set(age.mock.calls.map(call => call[0]))).toEqual(new Set([SCAN_A]));
    expect(log).toEqual([`remove-scan:${SCAN_A}`]);
    expect(hub.attach.upload).not.toHaveBeenCalled();
  });

  it('the drain is confined to the scan it was asked for', async () => {
    const log: string[] = [];
    const fs = createFakeScanFs({ [SCAN_A]: scanFiles(1), [SCAN_B]: scanFiles(1) }, log);
    const hub = createFakeAttach(log);
    let now = 1;
    await addScanToNote({ fs, attach: createFakeAttach(log, () => 'transient').attach, place: () => true, now: () => now }, NOTE, answerOf(SCAN_A, 1));
    await addScanToNote({ fs, attach: createFakeAttach(log, () => 'transient').attach, place: () => true, now: () => now }, NOTE, answerOf(SCAN_B, 1));
    now += 1;
    log.length = 0;
    expect(await drainPendingScanPages({ fs, attach: hub.attach, now: () => now }, SCAN_B)).toMatchObject({ uploaded: 1 });
    expect([...fs.dirs.keys()]).toEqual([SCAN_A]);
    expect(await countWaitingScanPages(fs)).toBe(1);
  });

  it('a manifest whose file name is a traversal is refused as a whole, so a valid first page in it is not uploaded either', async () => {
    const log: string[] = [];
    const evil = JSON.stringify({ ...good(), pages: [waitingPage, { ...waitingPage, file: '../../../page-002.jpg' }] });
    const fs = createFakeScanFs({ [SCAN_A]: { ...scanFiles(2), 'pending.json': evil } }, log);
    const hub = createFakeAttach(log);
    expect(await drainPendingScanPages({ fs, attach: hub.attach, now: () => 1 })).toMatchObject({ uploaded: 0 });
    expect(hub.attach.upload).not.toHaveBeenCalled();
    expect(log).toEqual([]);
  });

  it('a manifest that was valid and is then damaged on disk stops directing uploads at once; the pages stay until the day-old sweep', async () => {
    const log: string[] = [];
    const fs = createFakeScanFs({ [SCAN_A]: scanFiles(2) }, log);
    await addScanToNote({ fs, attach: createFakeAttach(log, () => 'transient').attach, place: () => true, now: () => 5 }, NOTE, answerOf(SCAN_A, 2));
    fs.dirs.get(SCAN_A)!.set('pending.json', serializeManifest(good()).slice(0, 60));
    const hub = createFakeAttach(log);
    expect(await drainPendingScanPages({ fs, attach: hub.attach, now: () => 6 })).toMatchObject({ uploaded: 0 });
    expect(hub.attach.upload).not.toHaveBeenCalled();
    expect(await sweepScans(fs)).toBe(0);
    expect(fs.dirs.get(SCAN_A)!.has('page-001.jpg')).toBe(true);
  });
});

// ---- availability, the buttons and the destinations -----------------------------------------------------------------------------------------------------

describe('availability states and the scan buttons (PD-228 without Play services)', () => {
  const cases: readonly [string, ScanAvailability, boolean, string | null][] = [
    ['pending (the module has not answered)', CHECKING, false, null],
    ['the module is absent from the build', { state: 'no-module' }, false, SCAN_NOT_IN_BUILD_LINE],
    ['Play services are missing', { state: 'unavailable', reason: 'play-services-1' }, false, SCAN_NO_PLAY_SERVICES_LINE],
    ['Play services are disabled', { state: 'unavailable', reason: 'play-services-3' }, false, SCAN_NO_PLAY_SERVICES_LINE],
    ['the module failed', { state: 'unavailable', reason: 'scanner-failed' }, false, SCAN_NO_PLAY_SERVICES_LINE],
    ['available', { state: 'available' }, true, null],
  ];
  it.each(cases)('%s', (_name, availability, showButtons, settingsLine) => { expect(scanControls(availability)).toEqual({ showButtons, settingsLine }); });

  it('only a clean available answer ever shows a button', () => {
    const answers: unknown[] = [undefined, null, 0, 1, 'available', true, [], {}, { available: 1 }, { available: 'true' }, { available: null }, { available: false }, { available: false, reason: 'play-services-18' }, { reason: 'x' }];
    for (const answer of answers) expect(scanControls(availabilityOf(answer)).showButtons, JSON.stringify(answer)).toBe(false);
    expect(scanControls(availabilityOf({ available: true })).showButtons).toBe(true);
    expect(availabilityOf({ available: false, reason: 'r'.repeat(500) })).toEqual({ state: 'unavailable', reason: 'r'.repeat(64) });
  });

  it('the first-use hint names the one-time network need and the module download', () => {
    expect(SCAN_FIRST_USE_HINT).toContain('network connection once');
    expect(SCAN_FIRST_USE_HINT).toContain('Google Play services');
  });
});

describe('the destinations each entry point offers', () => {
  const capture: ScanOrigin = { kind: 'capture' };
  const note: ScanOrigin = { kind: 'note', itemId: NOTE };
  const ok = (over: Partial<ScanAnswer> = {}): ScanAnswer => answerOf(SCAN_A, 3, over);
  const ids = (origin: ScanOrigin, answer: ScanAnswer) => planScanSheet(origin, answer).options.map(option => `${option.id}:${option.enabled ? 'on' : 'off'}`);

  it('the capture screen offers New PDF item only; a note offers it plus Add to this note', () => {
    expect(ids(capture, ok())).toEqual(['new-pdf:on']);
    expect(ids(note, ok())).toEqual(['new-pdf:on', 'note-pages:on']);
  });
  it('a scan with no PDF disables New PDF item and one with no pages disables Add to this note, each with the reason', () => {
    expect(ids(note, ok({ pdf: null }))).toEqual(['new-pdf:off', 'note-pages:on']);
    expect(ids(note, ok({ pages: [] }))).toEqual(['new-pdf:on', 'note-pages:off']);
    expect(planScanSheet(note, ok({ pdf: null })).options[0]!.detail).toBe('This scan has no PDF.');
    expect(planScanSheet(note, ok({ pages: [] })).options[1]!.detail).toBe('This scan has no pages.');
    expect(ids(capture, ok({ pdf: null }))).toEqual(['new-pdf:off']);
  });
  it('the preview counts pages, and the note option says offline pictures show as pending', () => {
    expect(planScanSheet(capture, ok()).preview).toBe('3 pages scanned.');
    expect(planScanSheet(capture, answerOf(SCAN_A, 1)).preview).toBe('1 page scanned.');
    expect(planScanSheet(capture, ok({ pages: [] })).preview).toBe('Scan finished.');
    expect(planScanSheet(note, ok()).options[1]!.detail).toContain('pending');
  });
  it('a scan from the capture screen can never reach the note destination, whatever the state machine is sent', () => {
    let state: SheetState = reduceSheet(reduceSheet(reduceSheet({ step: 'closed' }, { type: 'open' }), { type: 'scan-started' }), { type: 'scan-finished', answer: ok() });
    expect(state.step).toBe('choose');
    if (state.step === 'choose') expect(planScanSheet(capture, state.answer).options.some(option => option.id === 'note-pages')).toBe(false);
    state = reduceSheet(state, { type: 'save-started', destination: 'new-pdf' });
    expect(state.step).toBe('saving');
    // A save that fails returns to the choice with the scan kept; closing is refused while saving.
    expect(reduceSheet(state, { type: 'close' })).toBe(state);
    state = reduceSheet(state, { type: 'save-failed', message: 'x' });
    expect(state).toMatchObject({ step: 'choose', answer: ok() });
    expect(reduceSheet(state, { type: 'saved', message: 'y' })).toBe(state);
  });
  it('a failed scan is a calm sentence, a cancelled one is silent and a scan with files is never dropped by an event', () => {
    const failed = (reason: string | null, status: ScanAnswer['status'] = 'failed'): ScanAnswer => ({ status, reason, scanId: null, pages: [], pdf: null });
    expect(scanProblem(failed(null, 'cancelled'))).toBeNull();
    expect(scanProblem(failed('play-services-1', 'unavailable'))).toBe(SCAN_NO_PLAY_SERVICES_LINE);
    expect(scanProblem(failed('mlkit-16', 'unavailable'))).toContain('first scan');
    for (const reason of ['too-large', 'copy-failed', 'busy', 'no-result', null]) expect(scanProblem(failed(reason))).toMatch(/^[A-Z].*\.$/);
    const choose: SheetState = { step: 'choose', answer: ok(), message: null };
    for (const type of ['open', 'scan-started', 'scan-finished', 'saved'] as const) {
      const next = reduceSheet(choose, type === 'scan-finished' ? { type, answer: failed('busy') } : type === 'saved' ? { type, message: 'm' } : { type });
      expect(next).toBe(choose);
    }
  });
});

describe('the native answer is checked before anything uses it', () => {
  const dir = `/data/user/0/app/files/savesphere-scan/${SCAN_A}`;
  it('drops paths outside the scan directory, traversals and non-absolute paths, and fails an answer with nothing left', () => {
    const parsed = parseScanAnswer({ status: 'ok', scanId: SCAN_A, pages: [`${dir}/page-001.jpg`, `${dir}/../x/page-002.jpg`, '/data/user/0/app/files/other/page-003.jpg', 'page-004.jpg', `/data/user/0/app/files/savesphere-scan/${SCAN_B}/page-005.jpg`, 7, null], pdf: `/sdcard/${SCAN_A}/scan.pdf` });
    expect(parsed).toMatchObject({ status: 'ok', scanId: SCAN_A, pages: [`${dir}/page-001.jpg`], pdf: null });
    expect(parseScanAnswer({ status: 'ok', scanId: SCAN_A, pages: ['/etc/passwd'], pdf: null })).toMatchObject({ status: 'failed', reason: 'no-result' });
    for (const bad of [undefined, null, 'ok', 3, {}, { status: 'done' }, { status: 'ok', scanId: '../x', pages: [`${dir}/page-001.jpg`] }, { status: 'ok', scanId: SCAN_A.toUpperCase(), pages: [] }]) {
      expect(parseScanAnswer(bad)).toMatchObject({ status: 'failed', scanId: null, pages: [], pdf: null });
    }
  });
  it('caps the pages at 20 and keeps a non-ok status free of paths', () => {
    const many = Array.from({ length: 40 }, (_, i) => `${dir}/page-${String(i + 1).padStart(3, '0')}.jpg`);
    expect(parseScanAnswer({ status: 'ok', scanId: SCAN_A, pages: many, pdf: null }).pages).toHaveLength(20);
    expect(parseScanAnswer({ status: 'cancelled', scanId: SCAN_A, pages: many, pdf: `${dir}/scan.pdf` })).toEqual({ status: 'cancelled', reason: null, scanId: null, pages: [], pdf: null });
  });
});

// ---- the native adapter's availability ------------------------------------------------------------------------------------------------------------------

describe('scanner-native availability (the adapter over a stand-in module)', () => {
  afterEach(() => { vi.doUnmock('expo-modules-core'); vi.resetModules(); });
  const load = async (module: unknown | 'throws') => {
    vi.resetModules();
    vi.doMock('expo-modules-core', () => ({ requireOptionalNativeModule: () => { if (module === 'throws') throw new Error('no such module'); return module; } }));
    return import('./scanner-native');
  };

  it('no module in the build: scannerNative is null and the availability is no-module (asked once)', async () => {
    const native = await load(null);
    expect(native.scannerNative()).toBeNull();
    expect(await native.scanAvailability()).toEqual({ state: 'no-module' });
    expect(scanControls(await native.scanAvailability())).toEqual({ showButtons: false, settingsLine: SCAN_NOT_IN_BUILD_LINE });
  });
  it('a loader that throws, or a module missing its methods, is the same as no module', async () => {
    expect((await load('throws')).scannerNative()).toBeNull();
    expect((await load({ availability: async () => ({ available: true }) })).scannerNative()).toBeNull();
  });
  it('Play services missing: unavailable with the reason, no buttons, and a scan that rejects still answers', async () => {
    const native = await load({ availability: async () => ({ available: false, reason: 'play-services-1' }), scan: async () => { throw new Error('boom'); }, discardScan: async () => { throw new Error('gone'); } });
    expect(await native.scanAvailability()).toEqual({ state: 'unavailable', reason: 'play-services-1' });
    expect(scanControls(await native.scanAvailability()).showButtons).toBe(false);
    expect(await native.scannerNative()!.scan()).toMatchObject({ status: 'unavailable', reason: 'scanner-failed', pages: [] });
    await expect(native.scannerNative()!.discard(SCAN_A)).resolves.toBeUndefined();
  });
  it('an availability call that rejects is unavailable, never available; a healthy one shows the buttons and asks the module once', async () => {
    const throwing = await load({ availability: async () => { throw new Error('x'); }, scan: async () => null, discardScan: async () => null });
    expect(await throwing.scanAvailability()).toEqual({ state: 'unavailable', reason: 'scanner-failed' });
    const calls = vi.fn(async () => ({ available: true }));
    const healthy = await load({ availability: calls, scan: async () => ({ status: 'cancelled' }), discardScan: async () => null });
    expect(await healthy.scanAvailability()).toEqual({ state: 'available' });
    expect(await healthy.scanAvailability()).toEqual({ state: 'available' });
    expect(calls).toHaveBeenCalledTimes(1);
    expect(await healthy.scannerNative()!.scan()).toMatchObject({ status: 'cancelled' });
  });
});
