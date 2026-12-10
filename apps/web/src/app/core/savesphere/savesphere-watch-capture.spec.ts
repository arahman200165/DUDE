import { describe, expect, it } from 'vitest';
import { CAPTURE_DEFAULT_MAX_FILE_BYTES, CAPTURE_GLOBS_MAX, CAPTURE_GLOB_MAX_LENGTH, CAPTURE_MAX_MAX_FILE_BYTES, CAPTURE_MIN_MAX_FILE_BYTES } from '@dude-devtools/contracts/fs/watch-types';
import type { CaptureExistingPreview, FolderCaptureStatus } from '@dude-devtools/contracts/fs/watch-types';
import {
  CAPTURE_ERROR_LABELS, IMPORT_CLOSED, SIZE_LIMIT_MESSAGE, WATCH_CAPTURE_CONSEQUENCE_CLASS, WATCH_CAPTURE_IMPORT_ACTION, WATCH_CAPTURE_READONLY_NOTE,
  canStartImport, canStartPreview, captureReminderRequired, captureStatusView, checkCaptureDraft, checkCaptureEnable, describeCaptureError, diffDraft, draftFromSettings, enableCopy, globsToText,
  importResultView, parseGlobLines, parseSizeLimit, previewExpired, previewView, settingsFrom, shouldOfferStartAtLogin, sizeLimitToField,
  type ImportFlow,
} from './savesphere-watch-capture';

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

const status = (over: Partial<FolderCaptureStatus> = {}): FolderCaptureStatus => ({
  folderId: 'f', enabled: true, workLabel: false, phase: 'idle', captured: 3, newVersions: 0, skipped: 2, failed: 0, gone: 0, existingNotImported: 0, pending: 0, lastScanAt: null, lastError: null, progress: null, ...over,
});
const context = { settingEnabled: true, globalWatching: true, folderOn: true, folderAvailable: true };
const preview = (over: Partial<CaptureExistingPreview> = {}): CaptureExistingPreview => ({
  folderId: 'f', token: 't', expiresAt: '2026-12-09T10:01:00.000Z', files: 12, bytes: 3 * MIB, noteFiles: 4, skippedTooLarge: 0, skippedOther: 0, samples: ['a.md'], truncated: false, consequence: 'remote-write', ...over,
});

describe('declarations', () => {
  it('the import is a remote-write action and says sources are read-only', () => {
    expect([...WATCH_CAPTURE_CONSEQUENCE_CLASS]).toEqual(['remote-write']);
    expect(WATCH_CAPTURE_IMPORT_ACTION).toBe('savesphere.watch-import-existing');
    expect(WATCH_CAPTURE_READONLY_NOTE).toContain('never moves, renames or deletes');
    expect(WATCH_CAPTURE_READONLY_NOTE).toContain('not removed from SaveSphere');
  });
});

describe('parseGlobLines (the bounds of the main process)', () => {
  it('splits lines, trims, drops blanks and repeats', () => {
    expect(parseGlobLines('  *.pdf \r\n\n reports/**\n*.pdf\n', 'include')).toEqual({ ok: true, globs: ['*.pdf', 'reports/**'] });
    expect(parseGlobLines('', 'exclude')).toEqual({ ok: true, globs: [] });
  });

  it('refuses more than the maximum count and a glob that is too long', () => {
    const many = Array.from({ length: CAPTURE_GLOBS_MAX + 1 }, (_, i) => `*.e${i}`).join('\n');
    expect(parseGlobLines(many, 'include')).toMatchObject({ ok: false });
    expect(parseGlobLines(Array.from({ length: CAPTURE_GLOBS_MAX }, (_, i) => `*.e${i}`).join('\n'), 'include').ok).toBe(true);
    expect(parseGlobLines('a'.repeat(CAPTURE_GLOB_MAX_LENGTH), 'include').ok).toBe(true);
    expect(parseGlobLines('a'.repeat(CAPTURE_GLOB_MAX_LENGTH + 1), 'exclude')).toMatchObject({ ok: false });
  });

  it('refuses control characters, drives, leading backslashes and ..', () => {
    for (const bad of ['a\tb', 'C:\\x', 'c:*.md', '\\\\server\\share', '../up', 'a/../b', 'a\\..\\b']) expect(parseGlobLines(bad, 'include').ok, bad).toBe(false);
    expect(parseGlobLines('a..b', 'include').ok).toBe(true);
  });

  it('names the editor in the message', () => {
    expect(parseGlobLines('../x', 'exclude')).toMatchObject({ ok: false, message: expect.stringContaining('exclude') });
  });
});

describe('size limit', () => {
  it('converts MiB and GiB to bytes inside 1 KiB to 4 GiB', () => {
    expect(parseSizeLimit('1', 'GiB')).toEqual({ ok: true, bytes: GIB });
    expect(parseSizeLimit('0.5', 'GiB')).toEqual({ ok: true, bytes: GIB / 2 });
    expect(parseSizeLimit(' 250 ', 'MiB')).toEqual({ ok: true, bytes: 250 * MIB });
    expect(parseSizeLimit('4', 'GiB')).toEqual({ ok: true, bytes: CAPTURE_MAX_MAX_FILE_BYTES });
    expect(parseSizeLimit('0.001', 'MiB')).toEqual({ ok: true, bytes: Math.round(0.001 * MIB) });
  });

  it('refuses out of range and malformed numbers', () => {
    expect(parseSizeLimit('4.01', 'GiB')).toEqual({ ok: false, message: SIZE_LIMIT_MESSAGE });
    expect(parseSizeLimit('0', 'MiB')).toEqual({ ok: false, message: SIZE_LIMIT_MESSAGE });
    expect(parseSizeLimit('0.0005', 'MiB')).toEqual({ ok: false, message: SIZE_LIMIT_MESSAGE });
    for (const bad of ['', 'abc', '-1', '1e3', '1,5', '1.', '0x10']) expect(parseSizeLimit(bad, 'MiB').ok, bad).toBe(false);
    expect(CAPTURE_MIN_MAX_FILE_BYTES).toBe(1024);
  });

  it('shows a stored limit as whole GiB or as MiB', () => {
    expect(sizeLimitToField(CAPTURE_DEFAULT_MAX_FILE_BYTES)).toEqual({ text: '1', unit: 'GiB' });
    expect(sizeLimitToField(2 * GIB)).toEqual({ text: '2', unit: 'GiB' });
    expect(sizeLimitToField(1.5 * GIB)).toEqual({ text: '1536', unit: 'MiB' });
    expect(sizeLimitToField(1024)).toEqual({ text: '0.001', unit: 'MiB' });
  });
});

describe('draft', () => {
  it('starts from the defaults and round-trips settings', () => {
    expect(draftFromSettings(undefined)).toEqual({ include: '', exclude: '', sizeText: '1', sizeUnit: 'GiB' });
    const saved = { enabled: true, include: ['*.md'], exclude: ['drafts/**', 'x'], maxFileBytes: 200 * MIB };
    const draft = draftFromSettings(saved);
    expect(draft).toEqual({ include: '*.md', exclude: 'drafts/**\nx', sizeText: '200', sizeUnit: 'MiB' });
    const check = checkCaptureDraft(draft);
    expect(check.ok).toBe(true);
    if (check.ok) {
      expect(settingsFrom(check, true)).toEqual(saved);
      expect(diffDraft(saved, check)).toEqual({ changed: false, globsChanged: false });
    }
  });

  it('reports each bad field and applies nothing', () => {
    const check = checkCaptureDraft({ include: '../x', exclude: 'C:\\y', sizeText: 'huge', sizeUnit: 'MiB' });
    expect(check.ok).toBe(false);
    if (!check.ok) expect(Object.keys(check.errors).sort()).toEqual(['exclude', 'include', 'size']);
  });

  it('tells glob changes (which re-list existing files) from a size change', () => {
    const saved = { enabled: true, include: ['*.md'], exclude: [], maxFileBytes: GIB };
    const pick = (draft: Parameters<typeof checkCaptureDraft>[0]) => { const c = checkCaptureDraft(draft); if (!c.ok) throw new Error('bad'); return diffDraft(saved, c); };
    expect(pick({ include: '*.md', exclude: '', sizeText: '2', sizeUnit: 'GiB' })).toEqual({ changed: true, globsChanged: false });
    expect(pick({ include: '*.md\n*.pdf', exclude: '', sizeText: '1', sizeUnit: 'GiB' })).toEqual({ changed: true, globsChanged: true });
    expect(pick({ include: '*.md', exclude: 'tmp', sizeText: '1', sizeUnit: 'GiB' }).globsChanged).toBe(true);
    expect(globsToText(['a', 'b'])).toBe('a\nb');
  });
});

describe('turning capture on', () => {
  it('needs the acknowledgement exactly when the employer reminder applies (Work device)', () => {
    expect(captureReminderRequired(true)).toBe(true);
    expect(captureReminderRequired(false)).toBe(false);
    expect(checkCaptureEnable({ workDevice: true, acknowledged: false })).toMatchObject({ ok: false });
    expect(checkCaptureEnable({ workDevice: true, acknowledged: true })).toEqual({ ok: true });
    expect(checkCaptureEnable({ workDevice: false, acknowledged: false })).toEqual({ ok: true });
  });

  it('says so when background watching is off', () => {
    expect(enableCopy(true)).toEqual({ button: 'Turn on capture', watchingNote: null });
    expect(enableCopy(false).button).toContain('background watching');
    expect(enableCopy(false).watchingNote).toContain('Background watching is off');
  });
});

describe('captureStatusView', () => {
  it('is Off with no counts when capture is off', () => {
    const view = captureStatusView(undefined, { ...context, settingEnabled: false });
    expect(view).toMatchObject({ tone: 'off', word: 'Off', rows: [] });
  });

  it('pairs every tone with a glyph and a word', () => {
    const phases: Array<[Partial<FolderCaptureStatus>, string, string]> = [
      [{ phase: 'idle' }, 'ok', 'Capturing'],
      [{ phase: 'baseline' }, 'busy', 'Listing existing files'],
      [{ phase: 'scanning', progress: { done: 40, total: 100 } }, 'busy', 'Catching up'],
      [{ phase: 'importing' }, 'busy', 'Importing existing files'],
      [{ phase: 'unavailable' }, 'warn', 'Paused'],
      [{ phase: 'idle', lastError: 'agent-unavailable' }, 'error', 'Needs attention'],
    ];
    for (const [over, tone, word] of phases) {
      const view = captureStatusView(status(over), context);
      expect(view.tone).toBe(tone);
      expect(view.word).toBe(word);
      expect(view.glyph.length).toBeGreaterThan(0);
    }
    expect(captureStatusView(undefined, context).word).toBe('Starting');
  });

  it('says Catching up with progress while a reconcile scan runs', () => {
    const view = captureStatusView(status({ phase: 'scanning', progress: { done: 40, total: 100 } }), context);
    expect(view.catchingUp).toBe(true);
    expect(view.detail).toContain('40 of 100 files');
    expect(captureStatusView(status({ phase: 'scanning', progress: { done: 7, total: null } }), context).detail).toContain('7 files checked so far');
    expect(captureStatusView(status({ phase: 'idle' }), context).catchingUp).toBe(false);
  });

  it('explains why capture is paused', () => {
    const paused = status({ phase: 'unavailable' });
    expect(captureStatusView(paused, { ...context, globalWatching: false }).detail).toContain('Background watching is off');
    expect(captureStatusView(paused, { ...context, folderOn: false }).detail).toContain('switched off');
    expect(captureStatusView(paused, { ...context, folderAvailable: false }).detail).toContain('no longer has access');
    expect(captureStatusView(paused, context).detail).toContain('cannot be reached');
  });

  it('lists captured, skipped and last scan, and only the other counts that are not zero', () => {
    const quiet = captureStatusView(status({ lastScanAt: '2026-12-09T10:00:00.000Z' }), context);
    expect(quiet.rows.map((row) => row.key)).toEqual(['captured', 'skipped', 'scan']);
    const busy = captureStatusView(status({ newVersions: 2, failed: 1, pending: 4, existingNotImported: 9, gone: 3 }), context);
    expect(busy.rows.map((row) => row.key)).toEqual(['captured', 'skipped', 'failed', 'pending', 'existing', 'gone', 'scan']);
    expect(busy.rows.find((row) => row.key === 'captured')?.value).toBe('3 (2 new versions)');
    expect(busy.rows.find((row) => row.key === 'gone')?.value).toContain('kept in SaveSphere');
    expect(quiet.rows.find((row) => row.key === 'scan')?.value).not.toBe('not yet');
    expect(captureStatusView(status(), context).rows.find((row) => row.key === 'scan')?.value).toBe('not yet');
  });

  it('words closed errors and never echoes an unknown code', () => {
    for (const code of Object.keys(CAPTURE_ERROR_LABELS)) expect(describeCaptureError(code)).toBe(CAPTURE_ERROR_LABELS[code]);
    expect(describeCaptureError(null)).toBeNull();
    const unknown = describeCaptureError('C:\\secret\\path-failed');
    expect(unknown).toContain('reported a problem');
    expect(unknown).not.toContain('secret');
  });
});

describe('preview and import', () => {
  const now = Date.parse('2026-12-09T10:00:00.000Z');

  it('counts, labels the button with N and says nothing was sent', () => {
    const view = previewView(preview({ skippedTooLarge: 2, skippedOther: 1, samples: ['a.md', 'b/c.pdf'] }), now);
    expect(view.importLabel).toBe('Import 12 existing files');
    expect(view.headline).toBe('12 existing files would be imported.');
    expect(view.rows.map((row) => row.key)).toEqual(['files', 'notes', 'too-large', 'other']);
    expect(view.rows[0]?.value).toBe('12 (3.0 MiB)');
    expect(view.samples).toEqual(['a.md', 'b/c.pdf']);
    expect(view.sentNote).toContain('Nothing has been sent');
    expect(view.canImport).toBe(true);
  });

  it('singular, empty and truncated previews', () => {
    expect(previewView(preview({ files: 1 }), now).importLabel).toBe('Import 1 existing file');
    const empty = previewView(preview({ files: 0 }), now);
    expect(empty.canImport).toBe(false);
    expect(empty.headline).toBe('No existing files would be imported.');
    expect(previewView(preview({ truncated: true }), now).truncatedNote).toContain('very large');
  });

  it('an expired preview cannot be imported', () => {
    const p = preview();
    expect(previewExpired(p, now)).toBe(false);
    expect(previewExpired(p, Date.parse(p.expiresAt))).toBe(true);
    expect(previewExpired({ expiresAt: 'nonsense' }, now)).toBe(true);
    expect(previewView(p, Date.parse(p.expiresAt) + 1).canImport).toBe(false);
    expect(previewView(p, Date.parse(p.expiresAt) + 1).expired).toBe(true);
  });

  it('only a current, non-empty preview may start an import, and only a flow that is not already working may preview', () => {
    const flows: ImportFlow[] = [IMPORT_CLOSED, { kind: 'previewing' }, { kind: 'importing' }, { kind: 'failed', message: 'x' }, { kind: 'done', result: { folderId: 'f', submitted: 1, skipped: 0, failed: 0 } }];
    for (const flow of flows) expect(canStartImport(flow, now)).toBe(false);
    expect(canStartImport({ kind: 'preview', preview: preview() }, now)).toBe(true);
    expect(canStartImport({ kind: 'preview', preview: preview({ files: 0 }) }, now)).toBe(false);
    expect(canStartImport({ kind: 'preview', preview: preview() }, now + 120_000)).toBe(false);
    expect(flows.map((flow) => canStartPreview(flow))).toEqual([true, false, false, true, true]);
  });

  it('words the result', () => {
    expect(importResultView({ folderId: 'f', submitted: 10, skipped: 0, failed: 0 })).toEqual({ headline: '10 files were sent to SaveSphere.', detail: 'Nothing was skipped.' });
    expect(importResultView({ folderId: 'f', submitted: 1, skipped: 2, failed: 3 })).toEqual({ headline: '1 file was sent to SaveSphere.', detail: '2 skipped, 3 failed and will be retried by the next scan.' });
  });
});

describe('shouldOfferStartAtLogin', () => {
  const on = { supported: true, enabled: false, suggest: true };
  it('offers once capture is on, the app can register and the setting is off', () => {
    expect(shouldOfferStartAtLogin({ suggestion: on, dismissed: false, anyCaptureOn: true })).toBe(true);
  });
  it('stays quiet when dismissed, already on, unsupported, not suggested, unknown or no folder captures', () => {
    expect(shouldOfferStartAtLogin({ suggestion: on, dismissed: true, anyCaptureOn: true })).toBe(false);
    expect(shouldOfferStartAtLogin({ suggestion: { ...on, enabled: true }, dismissed: false, anyCaptureOn: true })).toBe(false);
    expect(shouldOfferStartAtLogin({ suggestion: { ...on, supported: false }, dismissed: false, anyCaptureOn: true })).toBe(false);
    expect(shouldOfferStartAtLogin({ suggestion: { ...on, suggest: false }, dismissed: false, anyCaptureOn: true })).toBe(false);
    expect(shouldOfferStartAtLogin({ suggestion: null, dismissed: false, anyCaptureOn: true })).toBe(false);
    expect(shouldOfferStartAtLogin({ suggestion: on, dismissed: false, anyCaptureOn: false })).toBe(false);
  });
});
