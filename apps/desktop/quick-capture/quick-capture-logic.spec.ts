import { CAPTURE_DRAFT_REMARK_MAX, CAPTURE_DRAFT_TEXT_MAX_CHARS, CAPTURE_DRAFT_URL_MAX, isCaptureUrl, parseCaptureChangedEvent, CAPTURE_METHODS } from '@dude-devtools/contracts';
import type { CaptureQueueState, CaptureStatus } from '@dude-devtools/contracts';
import {
  QUICK_REMARK_MAX, QUICK_TEXT_MAX, QUICK_URL_MAX, ackSentence, appearanceAttributes, applyClipboard, applyDroppedText, bannersFor, buildDraft, classifyInput, failureSentence, formatBytes, isHttpUrl,
  keyAction, queueSummary, recentRows, recentTitle, stateLabel, stateTone,
} from './quick-capture-logic';
import type { QuickKeyEvent } from './quick-capture-logic';
import { parseCaptureKey, parseQuickSubmit } from './quick-capture-contract';

const STATUS = (over: Partial<CaptureStatus> = {}): CaptureStatus => ({ blockedBy: null, message: null, counts: { locallySaved: 0, pendingUpload: 0, savedToHub: 0, failed: 0 }, nextAttemptAt: null, draining: false, ...over });
const key = (over: Partial<QuickKeyEvent> = {}): QuickKeyEvent => ({ key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, isComposing: false, ...over });

describe('limits match the contracts', () => {
  it('uses the same ceilings as the Agent', () => {
    expect(QUICK_REMARK_MAX).toBe(CAPTURE_DRAFT_REMARK_MAX);
    expect(QUICK_TEXT_MAX).toBe(CAPTURE_DRAFT_TEXT_MAX_CHARS);
    expect(QUICK_URL_MAX).toBe(CAPTURE_DRAFT_URL_MAX);
  });
});

describe('classifyInput', () => {
  it.each([
    ['', 'empty'], ['   \n ', 'empty'],
    ['https://example.com/a?b=1#c', 'url'], ['  http://localhost:4200/x  \n', 'url'],
    ['see https://example.com', 'text'], ['https://example.com and more', 'text'], ['https://a.example\nhttps://b.example', 'text'],
    ['ftp://example.com/x', 'text'], ['javascript:alert(1)', 'text'], ['file:///C:/x', 'text'], ['example.com', 'text'], ['hello', 'text'],
    ['https://user:pw@example.com/', 'text'],
  ])('%j is %s', (raw, kind) => { expect(classifyInput(raw)).toBe(kind); });

  it('agrees with the Agent about what a link is, so a classified link is never refused for its shape', () => {
    for (const value of ['https://example.com', 'http://x', 'https://u:p@x.example', 'mailto:a@b.c', 'https://' + 'a'.repeat(CAPTURE_DRAFT_URL_MAX)]) expect(isHttpUrl(value)).toBe(isCaptureUrl(value));
  });
});

describe('buildDraft', () => {
  it('sends a link as url and a note as text exactly as typed, with the remark trimmed', () => {
    expect(buildDraft({ text: ' https://example.com/x ', remark: '  later ', fileCount: 0 })).toEqual({ ok: true, draft: { url: 'https://example.com/x', remark: 'later' } });
    expect(buildDraft({ text: 'a note\nwith lines ', remark: '', fileCount: 0 })).toEqual({ ok: true, draft: { text: 'a note\nwith lines ' } });
    expect(buildDraft({ text: '', remark: '', fileCount: 2 })).toEqual({ ok: true, draft: {} });
    expect(buildDraft({ text: '', remark: 'why', fileCount: 1 })).toEqual({ ok: true, draft: { remark: 'why' } });
  });

  it('refuses nothing-to-save and over-long input before IPC', () => {
    expect(buildDraft({ text: '  ', remark: 'only a remark', fileCount: 0 })).toMatchObject({ ok: false, reason: 'empty' });
    expect(buildDraft({ text: 'x'.repeat(QUICK_TEXT_MAX + 1), remark: '', fileCount: 0 })).toMatchObject({ ok: false, reason: 'text-too-long' });
    expect(buildDraft({ text: 'x', remark: 'r'.repeat(QUICK_REMARK_MAX + 1), fileCount: 0 })).toMatchObject({ ok: false, reason: 'remark-too-long' });
  });

  it('every draft it builds passes main\'s strict parser and the Agent\'s capture.submit parser', () => {
    for (const input of [{ text: 'https://example.com', remark: 'r', fileCount: 0 }, { text: 'hello', remark: '', fileCount: 0 }, { text: '', remark: 'r', fileCount: 3 }]) {
      const built = buildDraft(input);
      if (!built.ok) throw new Error('expected ok');
      expect(parseQuickSubmit([{ draft: built.draft, grants: [] }]).ok).toBe(true);
      expect(CAPTURE_METHODS['capture.submit'].parse({ channel: 'quick', ...built.draft }).ok).toBe(true);
    }
  });
});

describe('clipboard and dropped text', () => {
  it('fills an empty box and appends on a new line otherwise', () => {
    expect(applyClipboard('', 'clip')).toBe('clip');
    expect(applyClipboard('  \n', 'clip')).toBe('clip');
    expect(applyClipboard('typed  \n', 'clip')).toBe('typed\nclip');
    expect(applyDroppedText('typed', '  https://x.example  ')).toBe('typed\nhttps://x.example');
    expect(applyDroppedText('typed', '   ')).toBe('typed');
  });
});

describe('save-state vocabulary (PD-164)', () => {
  it('labels the four states and nothing reads as saved by accident', () => {
    const labels: Record<CaptureQueueState, string> = { 'locally-saved': 'Locally saved', 'pending-upload': 'Pending upload', 'saved-to-hub': 'Saved to Hub', failed: 'Failed' };
    for (const [state, label] of Object.entries(labels)) expect(stateLabel(state as CaptureQueueState)).toBe(label);
    expect(stateLabel('something-new' as CaptureQueueState)).toBe('Pending upload');
    expect(stateTone('failed')).toBe('error');
    expect(stateTone('saved-to-hub')).toBe('success');
    expect(stateTone('pending-upload')).toBe('busy');
    expect(stateTone('locally-saved')).toBe('info');
  });

  it('words failures from closed codes, never a raw code or path', () => {
    expect(failureSentence('too-large')).toMatch(/too large/);
    expect(failureSentence('C:\\secret\\x')).toBe('This capture could not be uploaded.');
    expect(failureSentence(null)).toBe('This capture could not be uploaded.');
  });

  it('acknowledges locally with the time and the reason it is not uploading yet', () => {
    expect(ackSentence({ key: 'k', state: 'locally-saved', ackMs: 3.6, fileCount: 0, message: null })).toBe('Locally saved in 4 ms.');
    expect(ackSentence({ key: 'k', state: 'locally-saved', ackMs: 12, fileCount: 2, message: 'The Hub is not reachable.' })).toBe('Locally saved with 2 files in 12 ms. The Hub is not reachable.');
    expect(ackSentence({ key: 'k', state: 'locally-saved', ackMs: 1, fileCount: 1, message: null })).toBe('Locally saved with 1 file in 1 ms.');
  });

  it('summarises the queue by what is not in the Hub yet', () => {
    expect(queueSummary(null)).toBeNull();
    expect(queueSummary(STATUS())).toBeNull();
    expect(queueSummary(STATUS({ counts: { locallySaved: 1, pendingUpload: 2, savedToHub: 9, failed: 0 } }))).toBe('3 waiting to upload');
    expect(queueSummary(STATUS({ counts: { locallySaved: 0, pendingUpload: 0, savedToHub: 0, failed: 2 } }))).toBe('2 failed');
  });
});

describe('recent captures', () => {
  const entry = (over: Record<string, unknown> = {}) => ({ key: 'capture-key-0001', state: 'pending-upload' as const, errorCode: null, createdAt: '2026-12-08T10:00:00Z', title: null, textPreview: null, url: null, fileCount: 0, ...over });

  it('names a capture by title, then text, then link, then files, first line only and shortened', () => {
    expect(recentTitle(entry({ title: 'A title', textPreview: 'text' }))).toBe('A title');
    expect(recentTitle(entry({ textPreview: '\n\n first line \nsecond' }))).toBe('first line');
    expect(recentTitle(entry({ url: 'https://example.com/x' }))).toBe('https://example.com/x');
    expect(recentTitle(entry({ fileCount: 3 }))).toBe('3 files');
    expect(recentTitle(entry({ fileCount: 1 }))).toBe('1 file');
    expect(recentTitle(entry())).toBe('Capture');
    expect(recentTitle(entry({ textPreview: 'x'.repeat(200) })).length).toBe(80);
  });

  it('builds at most five rows, with Retry and a sentence only on failed ones', () => {
    const rows = recentRows(Array.from({ length: 8 }, (_, i) => entry({ key: `capture-key-000${i}`, state: i === 1 ? 'failed' : 'saved-to-hub', errorCode: i === 1 ? 'refused' : null, textPreview: `n${i}` })));
    expect(rows).toHaveLength(5);
    expect(rows[1]).toMatchObject({ canRetry: true, stateLabel: 'Failed', tone: 'error', detail: 'The Hub refused this capture.' });
    expect(rows.filter((r) => r.canRetry)).toHaveLength(1);
    expect(rows[0]).toMatchObject({ canRetry: false, detail: null, stateLabel: 'Saved to Hub' });
  });

  it('keys it forwards pass main\'s retry parser', () => {
    expect(parseCaptureKey(['capture-key-0001']).ok).toBe(true);
    for (const bad of [[], [5], ['short'], ['capture-key-0001', 'x'], ['C:\\x\\y\\z\\w']]) expect(parseCaptureKey(bad as unknown[]).ok).toBe(false);
  });
});

describe('banners', () => {
  it('says when the shortcut did not register and why captures wait, and nothing otherwise', () => {
    expect(bannersFor(STATUS(), false)).toEqual([]);
    expect(bannersFor(null, false)).toEqual([]);
    const both = bannersFor(STATUS({ blockedBy: 'category-off', message: null }), true);
    expect(both.map((b) => b.id)).toEqual(['hotkey', 'blocked']);
    expect(both[0].text).toMatch(/shortcut could not be registered/);
    expect(both[1].text).toMatch(/SaveSphere is not enabled/);
  });

  it('prefers the Agent\'s own sentence and covers every block reason', () => {
    expect(bannersFor(STATUS({ blockedBy: 'offline', message: 'The Hub is not reachable.' }), false)[0].text).toBe('The Hub is not reachable.');
    for (const reason of ['not-enrolled', 'category-off', 'paused', 'offline', 'device-refused', 'hub-unavailable'] as const) {
      const [banner] = bannersFor(STATUS({ blockedBy: reason }), false);
      expect(banner.text, reason).toMatch(/kept here/);
      expect(banner.text, reason).not.toMatch(/lost|discard/i);
    }
  });

  it('stays valid against a pushed capture.changed frame', () => {
    const frame = parseCaptureChangedEvent({ status: STATUS({ blockedBy: 'paused', message: 'Sync is paused.' }) });
    expect(frame && bannersFor(frame.status, false)).toHaveLength(1);
  });
});

describe('keyAction', () => {
  it('Enter saves, Shift+Enter is a newline in the box only, Esc hides, composition and other keys are left alone', () => {
    expect(keyAction(key(), true)).toBe('submit');
    expect(keyAction(key({ ctrlKey: true }), true)).toBe('submit');
    expect(keyAction(key({ metaKey: true }), false)).toBe('submit');
    expect(keyAction(key({ shiftKey: true }), true)).toBe('newline');
    expect(keyAction(key({ shiftKey: true }), false)).toBe('none');
    expect(keyAction(key({ altKey: true }), true)).toBe('none');
    expect(keyAction(key({ key: 'Escape' }), true)).toBe('hide');
    expect(keyAction(key({ isComposing: true }), true)).toBe('none');
    expect(keyAction(key({ isComposing: true, key: 'Escape' }), true)).toBe('none');
    expect(keyAction(key({ key: 'a' }), true)).toBe('none');
    expect(keyAction(key({ key: 'Tab' }), true)).toBe('none');
  });
});

describe('appearance and sizes', () => {
  it('maps the native scheme and contrast onto the generated theme attributes', () => {
    expect(appearanceAttributes({ prefersLight: false, prefersMoreContrast: false })).toEqual({ 'data-theme': 'dark', 'data-contrast': 'standard' });
    expect(appearanceAttributes({ prefersLight: true, prefersMoreContrast: true })).toEqual({ 'data-theme': 'light', 'data-contrast': 'high' });
  });
  it('formats sizes', () => {
    expect([0, 512, 1536, 10 * 1024, 5 * 1024 * 1024, 3 * 1024 ** 3, -1, Number.NaN].map(formatBytes)).toEqual(['0 B', '512 B', '1.5 KB', '10 KB', '5 MB', '3 GB', '', '']);
  });
});
