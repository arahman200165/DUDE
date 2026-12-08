import { describe, expect, it } from 'vitest';
import { AGENT_METHODS, isAgentMethod, parseAgentEvent } from './agent-protocol.js';
import {
  CAPTURE_AGENT_METHODS, CAPTURE_BLOCK_MESSAGES, CAPTURE_BLOCK_REASONS, CAPTURE_DRAFT_FILES_MAX, CAPTURE_METHODS, isCaptureAgentMethod, isCaptureSourcePath, isCaptureUrl,
} from './capture-agent.js';
import type { CaptureAgentMethod } from './capture-agent.js';

const parse = (method: CaptureAgentMethod, value: unknown) => (CAPTURE_METHODS[method].parse as (v: unknown) => { ok: boolean; params?: unknown })(value);
const ok = (method: CaptureAgentMethod, value: unknown): unknown => {
  const result = parse(method, value);
  expect(result.ok, `${method} ${JSON.stringify(value)}`).toBe(true);
  return result.params;
};
const refused = (method: CaptureAgentMethod, value: unknown): void => { expect(parse(method, value).ok, `${method} ${JSON.stringify(value)}`).toBe(false); };

describe('the capture method table', () => {
  it('names every method once, in the Agent allowlist, with a unique dude:savesphere:capture channel', () => {
    const channels = CAPTURE_AGENT_METHODS.map((m) => CAPTURE_METHODS[m].channel);
    expect(new Set(channels).size).toBe(channels.length);
    expect([...CAPTURE_AGENT_METHODS].sort()).toEqual(['capture.discard', 'capture.list', 'capture.retry', 'capture.status', 'capture.submit']);
    for (const m of CAPTURE_AGENT_METHODS) {
      expect(isAgentMethod(m)).toBe(true);
      expect(AGENT_METHODS.filter((x) => x === m)).toHaveLength(1);
      expect(CAPTURE_METHODS[m].channel).toMatch(/^dude:savesphere:capture:[a-z]+$/);
    }
    for (const v of ['capture.vault', 'constructor', '__proto__', 5, null]) expect(isCaptureAgentMethod(v)).toBe(false);
  });

  it('has a sentence for every blocking reason', () => {
    for (const reason of CAPTURE_BLOCK_REASONS) expect(CAPTURE_BLOCK_MESSAGES[reason].length).toBeGreaterThan(20);
  });
});

describe('capture.submit parsing', () => {
  it('accepts a text, a link, a remark and absolute paths on the two public channels', () => {
    expect(ok('capture.submit', { channel: 'quick', text: 'hello' })).toEqual({ channel: 'quick', text: 'hello' });
    expect(ok('capture.submit', { channel: 'drop', url: 'https://example.com/a?b=c', remark: 'r', paths: ['C:\\Users\\me\\a.txt', 'D:/b.png', '\\\\server\\share\\c.pdf', '/home/me/d'] })).toMatchObject({ channel: 'drop' });
  });

  it('refuses a channel the desktop may not claim, unknown keys, and prototype tricks', () => {
    for (const channel of ['ingest', 'gmail', 'mail-forward', 'watch-folder', 'share-android', '', 5, undefined]) refused('capture.submit', { channel, text: 'x' });
    refused('capture.submit', { channel: 'quick', text: 'x', extra: true });
    refused('capture.submit', { channel: 'quick', text: 'x', idempotencyKey: 'capture-key-0001' });
    refused('capture.submit', { channel: 'quick', text: 'x', files: ['upload-1'] });
    refused('capture.submit', JSON.parse('{"channel":"quick","__proto__":{"x":1}}'));
    refused('capture.submit', Object.create({ channel: 'quick' }));
    refused('capture.submit', [] as unknown);
    refused('capture.submit', null);
    refused('capture.submit', 'text');
  });

  it('bounds text, remark, title, link and the number and shape of paths', () => {
    refused('capture.submit', { channel: 'quick', text: 'x'.repeat(256 * 1024 + 1) });
    refused('capture.submit', { channel: 'quick', text: 5 });
    refused('capture.submit', { channel: 'quick', remark: 'x'.repeat(4001) });
    refused('capture.submit', { channel: 'quick', title: 'x'.repeat(301) });
    for (const url of ['javascript:alert(1)', 'file:///C:/x', 'data:text/html,x', 'https://user:pw@example.com/', 'not a url', '', `https://example.com/${'a'.repeat(8200)}`]) refused('capture.submit', { channel: 'quick', url });
    const many = Array.from({ length: CAPTURE_DRAFT_FILES_MAX + 1 }, (_, i) => `C:\\x\\${i}.txt`);
    refused('capture.submit', { channel: 'drop', paths: many });
    refused('capture.submit', { channel: 'drop', paths: ['C:\\a.txt', 'C:\\a.txt'] });
    refused('capture.submit', { channel: 'drop', paths: 'C:\\a.txt' });
    refused('capture.submit', { channel: 'drop', paths: [5] });
  });

  it('accepts only absolute local file paths: no relative, traversal, device namespace, NUL or oversize path', () => {
    for (const p of ['relative.txt', '.\\a.txt', '..\\a.txt', 'C:\\a\\..\\b.txt', '\\\\?\\C:\\a.txt', '\\\\.\\PhysicalDrive0', '//?/C:/a', 'C:', 'C:a.txt', 'file:///C:/a.txt', 'C:\\a\0.txt', '', `C:\\${'a'.repeat(4100)}`, '\\\\\\x']) {
      expect(isCaptureSourcePath(p), JSON.stringify(p)).toBe(false);
    }
    for (const p of ['C:\\a.txt', 'c:/a/b.txt', '\\\\host\\share\\f', '/tmp/a']) expect(isCaptureSourcePath(p), p).toBe(true);
    expect(isCaptureUrl('https://example.com')).toBe(true);
  });
});

describe('the other capture methods', () => {
  it('list: closed states and a bounded limit', () => {
    expect(ok('capture.list', {})).toEqual({});
    expect(ok('capture.list', { states: ['failed', 'failed', 'pending-upload'], limit: 20 })).toEqual({ states: ['failed', 'pending-upload'], limit: 20 });
    refused('capture.list', { states: ['deleted'] });
    refused('capture.list', { limit: 0 });
    refused('capture.list', { limit: 501 });
    refused('capture.list', { extra: 1 });
  });

  it('retry and discard take a queue key only, and discard needs the explicit boolean', () => {
    expect(ok('capture.retry', { key: '0198f3c2-7d1e-7abc-9def-0123456789ab' })).toEqual({ key: '0198f3c2-7d1e-7abc-9def-0123456789ab' });
    for (const key of ['', 'short', '../../etc/passwd', 'a b c d e f g h', 5, undefined]) { refused('capture.retry', { key }); refused('capture.discard', { key, confirmed: true }); }
    refused('capture.discard', { key: 'capture-key-0001' });
    refused('capture.discard', { key: 'capture-key-0001', confirmed: 'true' });
    expect(ok('capture.discard', { key: 'capture-key-0001', confirmed: false })).toEqual({ key: 'capture-key-0001', confirmed: false });
    expect(ok('capture.status', {})).toEqual({});
    refused('capture.status', { x: 1 });
  });
});

describe('the capture.changed push', () => {
  const status = { blockedBy: 'offline', message: 'x', counts: { locallySaved: 1, pendingUpload: 0, savedToHub: 2, failed: 0 }, nextAttemptAt: null, draining: false };
  it('is accepted with counts only, and refused when malformed', () => {
    expect(parseAgentEvent({ type: 'event', event: 'capture.changed', status })).toMatchObject({ event: 'capture.changed', status: { counts: { locallySaved: 1 } } });
    expect(parseAgentEvent({ type: 'event', event: 'capture.changed', status: { ...status, blockedBy: 'vault' } })).toBeNull();
    expect(parseAgentEvent({ type: 'event', event: 'capture.changed', status: { ...status, counts: { locallySaved: -1, pendingUpload: 0, savedToHub: 0, failed: 0 } } })).toBeNull();
    expect(parseAgentEvent({ type: 'event', event: 'capture.changed', status: { ...status, draining: 'no' } })).toBeNull();
    expect(parseAgentEvent({ type: 'event', event: 'capture.changed' })).toBeNull();
  });
});
