import { describe, expect, it } from 'vitest';
import {
  CLOSED, SCAN_FIRST_USE_HINT, SCAN_NOT_IN_BUILD_LINE, SCAN_NO_PLAY_SERVICES_LINE, availabilityOf, parseScanAnswer, planScanSheet, reduceSheet, scanControls, scanProblem,
  type ScanAnswer, type SheetState,
} from './model';

const ID = '0123456789abcdef0123456789abcdef';
const ok = (over: Partial<ScanAnswer> = {}): ScanAnswer => ({ status: 'ok', reason: null, scanId: ID, pages: [`/data/files/savesphere-scan/${ID}/page-001.jpg`, `/data/files/savesphere-scan/${ID}/page-002.jpg`], pdf: `/data/files/savesphere-scan/${ID}/scan.pdf`, ...over });

describe('availability and the scan buttons (PD-228 "Without Play services")', () => {
  it('shows the buttons only when the scanner is available', () => {
    expect(scanControls(availabilityOf({ available: true, reason: null }))).toEqual({ showButtons: true, settingsLine: null });
    expect(scanControls({ state: 'checking' })).toEqual({ showButtons: false, settingsLine: null });
  });
  it('hides them and explains without Play services', () => {
    const state = availabilityOf({ available: false, reason: 'play-services-1' });
    expect(state).toEqual({ state: 'unavailable', reason: 'play-services-1' });
    expect(scanControls(state)).toEqual({ showButtons: false, settingsLine: SCAN_NO_PLAY_SERVICES_LINE });
    expect(SCAN_NO_PLAY_SERVICES_LINE).toBe('Document scanning needs Google Play services on this device.');
  });
  it('says the build lacks the module when there is none', () => {
    expect(scanControls({ state: 'no-module' })).toEqual({ showButtons: false, settingsLine: SCAN_NOT_IN_BUILD_LINE });
  });
  it('treats a malformed or throwing answer as unavailable, never as available', () => {
    for (const bad of [null, undefined, 'yes', 3, {}, { available: 'true' }, { available: false }]) expect(scanControls(availabilityOf(bad)).showButtons).toBe(false);
  });
});

describe('parseScanAnswer', () => {
  it('accepts an ok answer with paths inside its own scan directory', () => {
    expect(parseScanAnswer({ status: 'ok', reason: null, scanId: ID, pages: ok().pages, pdf: ok().pdf })).toEqual(ok());
  });
  it('drops paths outside the scan directory and fails an ok answer with nothing left', () => {
    const outside = parseScanAnswer({ status: 'ok', scanId: ID, pages: ['/data/files/other/page-001.jpg', `/data/files/savesphere-scan/${ID}/../x.jpg`], pdf: '/etc/passwd' });
    expect(outside).toMatchObject({ status: 'failed', reason: 'no-result', pages: [], pdf: null });
  });
  it('maps malformed answers and bad scan IDs to failed', () => {
    for (const bad of [null, 'x', {}, { status: 'weird' }, { status: 'ok', scanId: 'nope', pages: ok().pages }]) expect(parseScanAnswer(bad).status).toBe('failed');
  });
  it('keeps cancelled and unavailable words without paths', () => {
    expect(parseScanAnswer({ status: 'cancelled' })).toMatchObject({ status: 'cancelled', pages: [], pdf: null });
    expect(parseScanAnswer({ status: 'unavailable', reason: 'play-services-2' })).toMatchObject({ status: 'unavailable', reason: 'play-services-2' });
  });
  it('caps the page list at 20', () => {
    const pages = Array.from({ length: 30 }, (_, i) => `/f/savesphere-scan/${ID}/page-${String(i + 1).padStart(3, '0')}.jpg`);
    expect(parseScanAnswer({ status: 'ok', scanId: ID, pages }).pages).toHaveLength(20);
  });
});

describe('scanProblem', () => {
  it('is silent for ok and cancelled and calm for the rest', () => {
    expect(scanProblem(ok())).toBeNull();
    expect(scanProblem({ ...ok(), status: 'cancelled' })).toBeNull();
    expect(scanProblem({ ...ok(), status: 'failed', reason: 'too-large' })).toContain('too large');
    expect(scanProblem({ ...ok(), status: 'failed', reason: 'copy-failed' })).toContain('free space');
    expect(scanProblem({ ...ok(), status: 'unavailable', reason: 'play-services-1' })).toBe(SCAN_NO_PLAY_SERVICES_LINE);
    expect(scanProblem({ ...ok(), status: 'unavailable', reason: 'mlkit-unavailable' })).toContain('network');
  });
  it('never echoes the reason word or a path', () => {
    expect(scanProblem({ ...ok(), status: 'failed', reason: '/secret/path' })).not.toContain('/secret');
  });
});

describe('planScanSheet', () => {
  it('offers "Add to this note" only for a scan started from a note', () => {
    expect(planScanSheet({ kind: 'capture' }, ok()).options.map(o => o.id)).toEqual(['new-pdf']);
    expect(planScanSheet({ kind: 'note', itemId: 'n1' }, ok()).options.map(o => o.id)).toEqual(['new-pdf', 'note-pages']);
  });
  it('previews the page count', () => {
    expect(planScanSheet({ kind: 'capture' }, ok()).preview).toBe('2 pages scanned.');
    expect(planScanSheet({ kind: 'capture' }, ok({ pages: [ok().pages[0]!] })).preview).toBe('1 page scanned.');
  });
  it('disables a destination whose input is missing, with the reason', () => {
    const plan = planScanSheet({ kind: 'note', itemId: 'n1' }, ok({ pdf: null, pages: [] }));
    expect(plan.options.every(o => !o.enabled)).toBe(true);
    expect(plan.options[0]!.detail).toBe('This scan has no PDF.');
  });
  it('says a new PDF works offline', () => { expect(planScanSheet({ kind: 'capture' }, ok()).options[0]!.detail).toContain('offline'); });
  it('has a first-use hint that names the one-time network need', () => { expect(SCAN_FIRST_USE_HINT).toMatch(/network connection once/); });
});

describe('reduceSheet', () => {
  const run = (events: Parameters<typeof reduceSheet>[1][], from: SheetState = CLOSED): SheetState => events.reduce(reduceSheet, from);
  it('walks open, scan, choose, save, done', () => {
    const state = run([{ type: 'open' }, { type: 'scan-started' }, { type: 'scan-finished', answer: ok() }, { type: 'save-started', destination: 'new-pdf' }, { type: 'saved', message: 'Saved' }]);
    expect(state).toEqual({ step: 'done', message: 'Saved' });
  });
  it('a cancelled scan returns to ready with no message', () => {
    expect(run([{ type: 'open' }, { type: 'scan-started' }, { type: 'scan-finished', answer: { ...ok(), status: 'cancelled' } }])).toEqual({ step: 'ready', message: null });
  });
  it('an unavailable scan returns to ready with the calm message', () => {
    const s = run([{ type: 'open' }, { type: 'scan-started' }, { type: 'scan-finished', answer: { ...ok(), status: 'unavailable', reason: 'play-services-1' } }]);
    expect(s).toEqual({ step: 'ready', message: SCAN_NO_PLAY_SERVICES_LINE });
  });
  it('a failed save keeps the scan in choose, and the sheet cannot be closed while scanning or saving', () => {
    const saving = run([{ type: 'open' }, { type: 'scan-started' }, { type: 'scan-finished', answer: ok() }, { type: 'save-started', destination: 'note-pages' }]);
    expect(reduceSheet(saving, { type: 'close' })).toBe(saving);
    const failed = reduceSheet(saving, { type: 'save-failed', message: 'No' });
    expect(failed).toMatchObject({ step: 'choose', message: 'No', answer: ok() });
    expect(reduceSheet({ step: 'scanning' }, { type: 'close' })).toEqual({ step: 'scanning' });
    expect(reduceSheet(failed, { type: 'close' })).toBe(CLOSED);
  });
});
