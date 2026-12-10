import { describe, expect, it } from 'vitest';
import {
  SAVESPHERE_CAPTURE_FILES_MAX, SAVESPHERE_CAPTURE_KEY_PATTERN, SAVESPHERE_CAPTURE_TEXT_MAX_LENGTH, SAVESPHERE_PUBLIC_CAPTURE_CHANNELS,
} from '@dude-devtools/contracts/hub';
import {
  CAPTURE_LIMITS, CaptureKeyKeeper, PREFILL_LIMITS, buildCaptureDraft, captureKeyAction, captureReceiptView, isCaptureQueued, isSharedKey, shareErrorMessage, sharedCaptureView, captureSignature, classifyCaptureInput, cleanCaptureText,
  describeCaptureBatch, newIdempotencyKey, parseCapturePrefill, toCaptureEnvelope,
} from './savesphere-capture';

const KEY = '0192f0f4-7b7a-7a3e-8e1a-4c1f9a6f2b11';
const NOW = new Date('2026-12-08T10:00:00.000Z');
const build = (fields: Parameters<typeof buildCaptureDraft>[0], fileCount = 0) => buildCaptureDraft(fields, fileCount, { channel: 'quick', key: KEY, now: NOW });

describe('the limits mirror the contract', () => {
  it('equal the envelope schema', () => {
    expect(CAPTURE_LIMITS.text).toBe(SAVESPHERE_CAPTURE_TEXT_MAX_LENGTH);
    expect(CAPTURE_LIMITS.files).toBe(SAVESPHERE_CAPTURE_FILES_MAX);
  });

  it('only claims channels a public capture route accepts', () => {
    for (const channel of ['quick', 'drop', 'bookmarklet', 'share-pwa'] as const) expect(SAVESPHERE_PUBLIC_CAPTURE_CHANNELS).toContain(channel);
  });
});

describe('newIdempotencyKey', () => {
  it('is a UUIDv7 that matches the key pattern', () => {
    const key = newIdempotencyKey();
    expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(new RegExp(SAVESPHERE_CAPTURE_KEY_PATTERN).test(key)).toBe(true);
  });

  it('carries the time in its first 48 bits, so keys sort by creation', () => {
    const fixed = (): Uint8Array => new Uint8Array(16);
    const a = newIdempotencyKey(Date.UTC(2026, 11, 8), fixed);
    const b = newIdempotencyKey(Date.UTC(2026, 11, 8) + 1, fixed);
    expect(a.slice(0, 8) + a.slice(9, 13)).toBe(Date.UTC(2026, 11, 8).toString(16).padStart(12, '0'));
    expect(a < b).toBe(true);
  });

  it('differs between calls', () => {
    expect(newIdempotencyKey()).not.toBe(newIdempotencyKey());
  });
});

describe('CaptureKeyKeeper', () => {
  it('keeps the key while the content is the same (a retry) and mints a new one when it changes', () => {
    let n = 0;
    const mint = (): string => `key-${(n += 1)}`;
    const keeper = new CaptureKeyKeeper();
    const first = keeper.keyFor('a', mint);
    expect(keeper.keyFor('a', mint)).toBe(first);
    expect(keeper.keyFor('b', mint)).not.toBe(first);
    keeper.reset();
    expect(keeper.keyFor('b', mint)).toBe('key-3');
  });

  it('signs text, link, title, remark and the files', () => {
    const file = new File(['x'], 'a.txt', { lastModified: 1 });
    expect(captureSignature({ text: 'a' }, [file])).not.toBe(captureSignature({ text: 'a' }, []));
    expect(captureSignature({ text: 'a' }, [file])).toBe(captureSignature({ text: 'a' }, [new File(['x'], 'a.txt', { lastModified: 1 })]));
    expect(captureSignature({ text: 'a' }, [])).not.toBe(captureSignature({ text: 'a', remark: 'r' }, []));
  });
});

describe('classifyCaptureInput', () => {
  it('reads text that is only one web link as a link', () => {
    expect(classifyCaptureInput('  https://example.com/a?b=1  ')).toEqual({ url: 'https://example.com/a?b=1' });
    expect(classifyCaptureInput('http://example.com')).toEqual({ url: 'http://example.com' });
  });

  it('keeps everything else as text', () => {
    expect(classifyCaptureInput('see https://example.com now')).toEqual({ text: 'see https://example.com now' });
    expect(classifyCaptureInput('javascript:alert(1)')).toEqual({ text: 'javascript:alert(1)' });
    expect(classifyCaptureInput('https://user:pw@example.com/')).toEqual({ text: 'https://user:pw@example.com/' });
    expect(classifyCaptureInput('ftp://example.com/file')).toEqual({ text: 'ftp://example.com/file' });
    expect(classifyCaptureInput('example.com')).toEqual({ text: 'example.com' });
  });

  it('answers nothing for blank input', () => {
    expect(classifyCaptureInput('  \n\t ')).toEqual({});
  });

  it('removes control characters and bidi overrides', () => {
    expect(cleanCaptureText('a\u0000b‮c\r\nd\u0007')).toBe('abc\nd');
  });
});

describe('buildCaptureDraft', () => {
  it('builds a text draft with the key, channel and clock it was given', () => {
    const result = build({ text: '  hello  ' });
    expect(result).toEqual({ ok: true, draft: { idempotencyKey: KEY, channel: 'quick', clientAt: NOW.toISOString(), text: 'hello' } });
  });

  it('turns a lone pasted link into a bookmark draft', () => {
    expect(build({ text: 'https://example.com/x' })).toMatchObject({ ok: true, draft: { url: 'https://example.com/x' } });
    expect((build({ text: 'https://example.com/x' }) as { draft: object }).draft).not.toHaveProperty('text');
  });

  it('takes a separate link field with a title, text and remark', () => {
    const result = build({ link: 'https://example.com', title: '  A  page ', text: 'selected', remark: ' why ' });
    expect(result).toMatchObject({ ok: true, draft: { url: 'https://example.com', title: 'A page', text: 'selected', remark: 'why' } });
  });

  it('refuses a link field that is not a plain web address', () => {
    for (const link of ['javascript:alert(1)', 'data:text/html,x', 'ftp://example.com', 'example.com', 'https://a.test/x y']) {
      expect(build({ link, text: 'x' })).toMatchObject({ ok: false });
    }
  });

  it('needs text, a link or a file', () => {
    expect(build({ text: '   ' })).toMatchObject({ ok: false });
    expect(build({ text: '' }, 1)).toMatchObject({ ok: true });
  });

  it('refuses, and never cuts, a text or remark over the limit, and too many files', () => {
    expect(build({ text: 'x'.repeat(CAPTURE_LIMITS.text + 1) })).toMatchObject({ ok: false });
    expect(build({ text: 'x', remark: 'r'.repeat(CAPTURE_LIMITS.remark + 1) })).toMatchObject({ ok: false });
    expect(build({}, CAPTURE_LIMITS.files + 1)).toMatchObject({ ok: false });
  });

  it('cuts a title to the limit', () => {
    const result = build({ text: 'x', title: 't'.repeat(500) });
    expect(result.ok && result.draft.title?.length).toBe(CAPTURE_LIMITS.title);
  });

  it('produces envelopes the contract accepts, with the upload ids in order', () => {
    const draft = build({ link: 'https://example.com', text: 'body', title: 't', remark: 'r' });
    if (!draft.ok) throw new Error('draft');
    const envelope = toCaptureEnvelope(draft.draft, ['up1', 'up2']);
    expect(envelope).toEqual({ idempotencyKey: KEY, channel: 'quick', clientAt: NOW.toISOString(), title: 't', text: 'body', url: 'https://example.com', files: ['up1', 'up2'], remark: 'r' });
    expect(toCaptureEnvelope(draft.draft, [])).not.toHaveProperty('files');
  });
});

describe('captureKeyAction', () => {
  const key = (init: Partial<Parameters<typeof captureKeyAction>[0]> = {}) => captureKeyAction({ key: 'Enter', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...init });

  it('saves on Enter and breaks the line on Shift, Ctrl and Cmd + Enter', () => {
    expect(key()).toBe('submit');
    expect(key({ shiftKey: true })).toBe('newline');
    expect(key({ ctrlKey: true })).toBe('newline');
    expect(key({ metaKey: true })).toBe('newline');
  });

  it('leaves Alt+Enter, other keys and an input method that is composing alone', () => {
    expect(key({ altKey: true })).toBe('none');
    expect(key({ key: 'a' })).toBe('none');
    expect(key({ isComposing: true })).toBe('none');
  });
});

describe('parseCapturePrefill (the address is hostile)', () => {
  it('reads the bookmarklet fields', () => {
    expect(parseCapturePrefill('?url=https%3A%2F%2Fexample.com%2Fa%3Fb%3D1&title=Hello%20world&text=a%20selection&popup=1')).toEqual({
      url: 'https://example.com/a?b=1', title: 'Hello world', text: 'a selection', popup: true, urlIgnored: false, truncated: false,
    });
  });

  it('drops a url that is not a plain web link and never returns it', () => {
    for (const url of ['javascript:alert(1)', 'data:text/html,<script>1</script>', 'file:///etc/passwd', 'https://user:pw@example.com/', 'blob:https://example.com/x', 'about:blank', 'https://a.test/ x']) {
      const prefill = parseCapturePrefill(new URLSearchParams({ url }));
      expect(prefill.url).toBe('');
      expect(prefill.urlIgnored).toBe(true);
    }
  });

  it('leaves markup as plain text (it is only ever put in a field or a text node)', () => {
    const prefill = parseCapturePrefill(new URLSearchParams({ title: '<img src=x onerror=alert(1)>', text: '<script>alert(1)</script>' }));
    expect(prefill.title).toBe('<img src=x onerror=alert(1)>');
    expect(prefill.text).toBe('<script>alert(1)</script>');
  });

  it('strips control characters and bidi overrides', () => {
    const prefill = parseCapturePrefill(new URLSearchParams({ title: 'a\u0000b‮c\nd', text: 'x\u0007y‮z' }));
    expect(prefill.title).toBe('abc d');
    expect(prefill.text).toBe('xyz');
  });

  it('cuts long values to their limits and says the text was cut', () => {
    const prefill = parseCapturePrefill(new URLSearchParams({ title: 't'.repeat(1000), text: 'x'.repeat(PREFILL_LIMITS.text + 50), url: `https://a.test/${'x'.repeat(9000)}` }));
    expect(prefill.title).toHaveLength(PREFILL_LIMITS.title);
    expect(prefill.text).toHaveLength(PREFILL_LIMITS.text);
    expect(prefill.truncated).toBe(true);
    expect(prefill.url).toBe('');
    expect(prefill.urlIgnored).toBe(true);
  });

  it('reads only the first of a repeated parameter and only popup=1 as popup', () => {
    expect(parseCapturePrefill('url=https://a.test/1&url=javascript:alert(1)').url).toBe('https://a.test/1');
    expect(parseCapturePrefill('popup=true').popup).toBe(false);
    expect(parseCapturePrefill('').popup).toBe(false);
  });

  it('handles an empty or garbage query', () => {
    expect(parseCapturePrefill('')).toEqual({ url: '', title: '', text: '', popup: false, urlIgnored: false, truncated: false });
    expect(() => parseCapturePrefill('%E0%A4%A&url=%')).not.toThrow();
  });
});

describe('the words', () => {
  it('uses the PD-164 vocabulary and honest text for a receipt', () => {
    const view = captureReceiptView({ itemId: 'i1', key: KEY, channel: 'quick', outcome: 'created', duplicate: false });
    expect(view).toMatchObject({ label: 'saved to Hub', message: 'Saved to inbox.', itemId: 'i1', link: ['/savesphere', 'i1'] });
    expect(captureReceiptView({ itemId: 'i1', key: KEY, channel: 'quick', outcome: 'seen-again', duplicate: false }).message).toContain('already had this');
    expect(captureReceiptView({ itemId: 'i1', key: KEY, channel: 'quick', outcome: 'created', duplicate: true }).message).toBe('Saved to inbox.');
  });

  it('words a capture that is only in the queue as locally saved, with no item to open', () => {
    const queued = { queued: true as const, key: KEY, state: 'locally-saved' as const };
    expect(isCaptureQueued(queued)).toBe(true);
    expect(isCaptureQueued({ itemId: 'i1', key: KEY, channel: 'quick', outcome: 'created', duplicate: false })).toBe(false);
    expect(captureReceiptView(queued)).toMatchObject({ state: 'locally-saved', label: 'locally saved', itemId: null, link: null, message: expect.stringContaining('Saved on this device') });
    expect(sharedCaptureView()).toMatchObject({ state: 'locally-saved', label: 'locally saved', link: null });
  });

  it('words the share-target errors from a closed set and never from the address', () => {
    for (const code of ['empty', 'too-large', 'too-many', 'invalid', 'unreadable', 'storage', 'failed']) expect(shareErrorMessage(code), code).toMatch(/nothing/i);
    expect(shareErrorMessage('<script>alert(1)</script>')).toBe(shareErrorMessage('failed'));
    expect(isSharedKey('0192f0f4-7b7a-7a3e-8e1a-4c1f9a6f2b11')).toBe(true);
    for (const bad of [null, '', 'short', '<img src=x>', 'a b c d e f g h', 'x'.repeat(129)]) expect(isSharedKey(bad), String(bad)).toBe(false);
  });

  it('summarizes a batch', () => {
    expect(describeCaptureBatch(1, 0)).toBe('Saved 1 item to inbox.');
    expect(describeCaptureBatch(3, 0)).toBe('Saved 3 items to inbox.');
    expect(describeCaptureBatch(2, 1)).toBe('Saved 2 items to inbox; 1 could not be saved.');
    expect(describeCaptureBatch(0, 2)).toContain('2 items could not be saved');
    expect(describeCaptureBatch(0, 0)).toBe('Nothing to capture.');
    expect(describeCaptureBatch(0, 0, 2)).toBe('Saved 2 items on this device (they upload to your Hub next).');
    expect(describeCaptureBatch(0, 0, 1)).toBe('Saved 1 item on this device (it uploads to your Hub next).');
    expect(describeCaptureBatch(1, 1, 2)).toBe('Saved 1 item to inbox; saved 2 items on this device (they upload to your Hub next); 1 could not be saved.');
  });
});
