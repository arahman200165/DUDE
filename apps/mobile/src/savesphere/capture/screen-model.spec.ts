import { describe, expect, it } from 'vitest';
import { CAPTURE_FILES_MAX } from '@dude-devtools/savesphere/limits';
import type { CaptureEntryView } from './reconcile';
import type { DrainResult } from './runner';
import { CaptureQueueError } from './store';
import {
  ACK_BUDGET_MS, EMPTY_FORM, MODE_CHOICES, NO_DISCARD, askDiscard, buildDraft, cancelDiscard, canUploadNow, captureAvailability, captureBanner, checkLink, checkNote, checkRemark, confirmedDiscard,
  createErrorMessage, describeAck, describeDrain, droppedFilesMessage, fileDraftOf, initialMode, mergePickedFiles, parseCaptureRouteParams, queueHeadline, retryIn, sharedNotice, toCaptureRows,
  type CaptureForm,
} from './screen-model';

const KEY_A = '0198a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b';
const KEY_B = '0198a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2c';
const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);

const entry = (over: Partial<CaptureEntryView> = {}): CaptureEntryView => ({
  key: KEY_A, state: 'locally-saved', label: 'locally saved', preview: 'A note', createdAt: NOW - 30_000, fileCount: 0, totalBytes: 0, filesUploaded: 0, attempts: 0, nextAttemptAt: null,
  failureMessage: null, canRetry: false, canDiscard: true, ...over,
});
const form = (over: Partial<CaptureForm>): CaptureForm => ({ ...EMPTY_FORM, ...over });
const drain = (over: Partial<DrainResult> = {}): DrainResult => ({ sent: 0, failed: 0, retrying: 0, blocked: null, nextWakeAt: null, ...over });

describe('route parameters', () => {
  it('accepts a fixed mode word or a UUIDv7 key and nothing else', () => {
    expect(parseCaptureRouteParams({})).toEqual({});
    expect(parseCaptureRouteParams({ mode: 'photo' })).toEqual({ mode: 'photo' });
    expect(parseCaptureRouteParams({ shared: KEY_A })).toEqual({ shared: KEY_A });
    expect(parseCaptureRouteParams({ mode: 'bogus' })).toEqual({});
    expect(parseCaptureRouteParams({ shared: 'not-a-key', mode: 'link' })).toEqual({ mode: 'link' });
    expect(parseCaptureRouteParams({ shared: '../../x' })).toEqual({});
  });

  it('lets a valid key win over a mode and reads the first value of a repeated parameter', () => {
    expect(parseCaptureRouteParams({ shared: KEY_A, mode: 'note' })).toEqual({ shared: KEY_A });
    expect(parseCaptureRouteParams({ mode: ['link', 'note'] })).toEqual({ mode: 'link' });
    expect(parseCaptureRouteParams({ mode: [] })).toEqual({});
  });

  it('opens in the named mode, else Note', () => {
    expect(initialMode({})).toBe('note');
    expect(initialMode({ shared: KEY_A })).toBe('note');
    expect(initialMode({ mode: 'photo' })).toBe('photo');
    expect(MODE_CHOICES.map((choice) => choice.id)).toEqual(['note', 'link', 'photo']);
  });
});

describe('note, link and remark checks', () => {
  it('refuses an empty or over-limit note and counts a good one', () => {
    expect(checkNote('   ')).toMatchObject({ ok: false, empty: true });
    expect(checkNote('x'.repeat(256 * 1024 + 1))).toMatchObject({ ok: false, empty: false });
    expect(checkNote('é'.repeat(140_000))).toMatchObject({ ok: false });
    expect(checkNote('hello')).toEqual({ ok: true, summary: '5 characters, 5 B of 256 KiB' });
  });

  it('accepts only one http or https address and says how it will be saved', () => {
    const ok = checkLink('  https://Example.com/a?utm_source=x  ');
    expect(ok).toMatchObject({ ok: true, url: 'https://Example.com/a?utm_source=x', host: 'example.com' });
    expect(ok.ok && ok.summary).toContain('bookmark for example.com');
    expect(checkLink('http://localhost:8080/x')).toMatchObject({ ok: true, host: 'localhost' });
  });

  it('refuses everything else with a sentence that names the problem', () => {
    expect(checkLink('')).toMatchObject({ ok: false, empty: true });
    expect(checkLink('example.com')).toMatchObject({ ok: false, message: 'Start the link with https:// or http://.' });
    for (const text of ['ftp://example.com/x', 'javascript:alert(1)', 'mailto:a@b.c', 'file:///etc/passwd', 'content://x/y']) {
      expect(checkLink(text), text).toMatchObject({ ok: false, message: 'Only http and https links can be saved. Save anything else as a note.' });
    }
    expect(checkLink('https://exa mple.com')).toMatchObject({ ok: false });
    expect(checkLink(`https://example.com/${'a'.repeat(8200)}`)).toMatchObject({ ok: false });
    expect(checkLink('https://')).toMatchObject({ ok: false });
  });

  it('limits the remark', () => {
    expect(checkRemark('why')).toBeNull();
    expect(checkRemark('x'.repeat(4001))).not.toBeNull();
  });
});

describe('picked files', () => {
  it('turns picker assets into capture files with a name and a MIME type the queue accepts', () => {
    expect(fileDraftOf({ uri: 'content://docs/a%20b.pdf', name: 'a b.pdf', mimeType: 'application/pdf' }, 0)).toEqual({ sourceUri: 'content://docs/a%20b.pdf', name: 'a b.pdf', mime: 'application/pdf' });
    expect(fileDraftOf({ uri: 'file:///cache/IMG_1.jpg', fileName: 'IMG_1.jpg', mimeType: null }, 0)?.mime).toBe('image/jpeg');
    expect(fileDraftOf({ uri: 'file:///cache/x.bin', name: 'x.bin', mimeType: '*/*' }, 0)?.mime).toBe('application/octet-stream');
    expect(fileDraftOf({ uri: 'content://docs/Report%202026.txt' }, 3)).toMatchObject({ name: 'Report 2026.txt', mime: 'text/plain' });
    expect(fileDraftOf({ uri: 'content://' }, 2)?.name).toBe('file-3');
  });

  it('refuses an address that is not a file or content URI', () => {
    for (const uri of ['https://example.com/a.png', 'data:text/plain;base64,AA==', '/cache/a.png', '']) expect(fileDraftOf({ uri, name: 'a.png' }, 0), uri).toBeNull();
  });

  it('keeps each source once and never passes the file cap', () => {
    const files = Array.from({ length: CAPTURE_FILES_MAX - 1 }, (_, i) => ({ sourceUri: `file:///c/${i}`, name: `${i}`, mime: 'a/b' }));
    const more = [files[0]!, { sourceUri: 'file:///c/new1', name: 'n1', mime: 'a/b' }, { sourceUri: 'file:///c/new2', name: 'n2', mime: 'a/b' }];
    const merged = mergePickedFiles(files, more);
    expect(merged.files).toHaveLength(CAPTURE_FILES_MAX);
    expect(merged.dropped).toBe(1);
    expect(droppedFilesMessage(0)).toBeNull();
    expect(droppedFilesMessage(1)).toContain('1 file was left out');
    expect(droppedFilesMessage(3)).toContain('3 files were left out');
  });
});

describe('the draft', () => {
  it('builds a note, a link or a file capture with the remark, and ignores the other modes inputs', () => {
    expect(buildDraft(form({ mode: 'note', text: 'hi', link: 'https://x.y', remark: ' why ' }))).toEqual({ ok: true, draft: { text: 'hi', remark: 'why' } });
    expect(buildDraft(form({ mode: 'link', text: 'ignored', link: 'https://example.com/p' }))).toEqual({ ok: true, draft: { url: 'https://example.com/p' } });
    const files = [{ sourceUri: 'file:///c/a', name: 'a', mime: 'a/b' }];
    expect(buildDraft(form({ mode: 'photo', files }))).toEqual({ ok: true, draft: { files } });
  });

  it('says why a capture cannot be saved', () => {
    expect(buildDraft(form({ mode: 'note', text: '' }))).toMatchObject({ ok: false });
    expect(buildDraft(form({ mode: 'link', link: 'nope' }))).toMatchObject({ ok: false, message: 'Start the link with https:// or http://.' });
    expect(buildDraft(form({ mode: 'photo' }))).toMatchObject({ ok: false });
    expect(buildDraft(form({ mode: 'note', text: 'hi', remark: 'x'.repeat(4001) }))).toMatchObject({ ok: false });
  });

  it('maps a store refusal to a fixed sentence and never shows the error text', () => {
    for (const code of ['empty', 'too-large', 'too-many-files', 'file-unreadable', 'invalid'] as const) {
      const message = createErrorMessage(new CaptureQueueError(code, `internal detail for ${code} /data/user/0/path`));
      expect(message).not.toContain('internal detail');
      expect(message.length).toBeGreaterThan(10);
    }
    expect(createErrorMessage(new Error('EACCES /data/user/0/x'))).toBe('The capture could not be saved on this phone. Check its free space and try again.');
  });
});

describe('the local acknowledgement', () => {
  it('is the word locally saved and is within the 200 ms budget for a text or link capture', () => {
    expect(describeAck(1000, 1000 + ACK_BUDGET_MS, 0)).toMatchObject({ label: 'locally saved', elapsedMs: 200, withinBudget: true });
    expect(describeAck(1000, 1201, 0).withinBudget).toBe(false);
    expect(describeAck(1000, 900, 0).elapsedMs).toBe(0);
  });

  it('has no budget when files had to be copied first, and says how many', () => {
    const ack = describeAck(0, 5000, 2);
    expect(ack.withinBudget).toBeNull();
    expect(ack.announcement).toContain('2 files copied to this phone');
    expect(describeAck(0, 10, 1).announcement).toContain('1 file copied');
  });
});

describe('availability and the blocked banner', () => {
  it('can upload only when a Hub session exists and SaveSphere is on', () => {
    expect(captureAvailability(null)).toEqual({ canUpload: false, reason: 'not-enrolled' });
    expect(captureAvailability({ connected: false, categoryOn: true })).toEqual({ canUpload: false, reason: 'not-enrolled' });
    expect(captureAvailability({ connected: true, categoryOn: false })).toEqual({ canUpload: false, reason: 'category-off' });
    expect(captureAvailability({ connected: true, categoryOn: true })).toEqual({ canUpload: true, reason: null });
  });

  it('shows Waiting for Hub, SaveSphere is off, and the reason the last pass found', () => {
    expect(captureBanner(captureAvailability(null), null)).toMatchObject({ title: 'Waiting for Hub', reason: 'not-enrolled', tone: 'warn' });
    expect(captureBanner(captureAvailability({ connected: true, categoryOn: false }), null)).toMatchObject({ title: 'SaveSphere is off', reason: 'category-off' });
    const open = captureAvailability({ connected: true, categoryOn: true });
    expect(captureBanner(open, null)).toBeNull();
    expect(captureBanner(open, drain())).toBeNull();
    expect(captureBanner(open, drain({ blocked: 'offline' }))).toMatchObject({ title: 'Waiting for Hub', reason: 'offline' });
    expect(captureBanner(open, drain({ blocked: 'device-refused' }))).toMatchObject({ title: 'Hub refused this device', tone: 'error' });
    // What the phone already knows wins over what the last pass found.
    expect(captureBanner(captureAvailability(null), drain({ blocked: 'offline' }))?.reason).toBe('not-enrolled');
  });

  it('words the last upload pass', () => {
    expect(describeDrain(null)).toBeNull();
    expect(describeDrain(drain())).toBeNull();
    expect(describeDrain(drain({ sent: 2, failed: 1, retrying: 1 }))).toBe('2 captures sent to the Hub, 1 capture failed, 1 capture will be retried.');
  });
});

describe('Waiting to upload', () => {
  it('lists the newest first and puts the shared capture on top, highlighted', () => {
    const entries = [entry({ key: KEY_A, createdAt: NOW - 60_000 }), entry({ key: KEY_B, createdAt: NOW - 5_000, preview: 'Newer' })];
    expect(toCaptureRows(entries, NOW, null).map((row) => row.key)).toEqual([KEY_B, KEY_A]);
    const shared = toCaptureRows(entries, NOW, KEY_A);
    expect(shared.map((row) => row.key)).toEqual([KEY_A, KEY_B]);
    expect(shared.map((row) => row.highlighted)).toEqual([true, false]);
    expect(toCaptureRows(entries, NOW, '0198a1b2-c3d4-7e5f-8a6b-000000000000').some((row) => row.highlighted)).toBe(false);
  });

  it('maps every state to a PD-164 word and a tone, never colour alone', () => {
    const rows = toCaptureRows([entry({ key: KEY_A, state: 'locally-saved' }), entry({ key: KEY_B, state: 'pending-upload', label: 'pending upload' }), entry({ key: 'u', state: 'unreadable', label: 'failed' })], NOW, null);
    expect(rows.map((row) => [row.label, row.tone]).sort()).toEqual([['failed', 'error'], ['locally saved', 'warn'], ['pending upload', 'busy']]);
    for (const row of rows) expect(row.accessibilityLabel.startsWith(row.label)).toBe(true);
  });

  it('shows upload progress, the next retry, attempts and the failure sentence', () => {
    const uploading = toCaptureRows([entry({ state: 'pending-upload', fileCount: 3, filesUploaded: 1, totalBytes: 3 * 1024 * 1024 })], NOW, null)[0]!;
    expect(uploading.detail).toContain('3 files, 3.0 MiB');
    expect(uploading.detail).toContain('uploading, 1 of 3 files');
    const waiting = toCaptureRows([entry({ state: 'pending-upload', attempts: 3, nextAttemptAt: NOW + 30_000 })], NOW, null)[0]!;
    expect(waiting.detail).toContain('will retry in 30 s');
    expect(waiting.detail).toContain('tried 3 times');
    const failed = toCaptureRows([entry({ state: 'failed', label: 'failed', failureMessage: 'The Hub refused this capture. Retry it, or discard it.', canRetry: true })], NOW, null)[0]!;
    expect(failed.failureMessage).toContain('Hub refused');
    expect(failed.canRetry).toBe(true);
    expect(failed.accessibilityLabel).toContain('The Hub refused this capture');
  });

  it('words times and the headline', () => {
    expect(retryIn(30_000)).toBe('in 30 s');
    expect(retryIn(300_000)).toBe('in 5 min');
    expect(retryIn(7_200_000)).toBe('in 2 h');
    expect(queueHeadline([])).toBe('Nothing is waiting to upload.');
    expect(queueHeadline([entry(), entry({ key: KEY_B, state: 'failed', label: 'failed' })])).toBe('2 captures waiting: 1 locally saved, 1 failed.');
  });

  it('allows Upload now only when something can be sent and the phone can reach a Hub', () => {
    const open = captureAvailability({ connected: true, categoryOn: true });
    expect(canUploadNow([entry()], open)).toBe(true);
    expect(canUploadNow([entry({ state: 'failed' })], open)).toBe(false);
    expect(canUploadNow([], open)).toBe(false);
    expect(canUploadNow([entry()], captureAvailability(null))).toBe(false);
  });

  it('explains a shared key that is still waiting and one that is gone', () => {
    expect(sharedNotice([entry()], null)).toBeNull();
    expect(sharedNotice([entry({ key: KEY_A })], KEY_A)).toContain('highlighted below');
    expect(sharedNotice([entry({ key: KEY_B })], KEY_A)).toContain('no longer waiting');
  });
});

describe('discard is two steps on the same capture', () => {
  it('discards nothing until the capture that was asked about is confirmed', () => {
    expect(confirmedDiscard(NO_DISCARD, KEY_A)).toBeNull();
    const asked = askDiscard(KEY_A);
    expect(confirmedDiscard(asked, KEY_B)).toBeNull();
    expect(confirmedDiscard(asked, KEY_A)).toBe(KEY_A);
    expect(confirmedDiscard(cancelDiscard(), KEY_A)).toBeNull();
  });
});
