import { describe, expect, it } from 'vitest';
import { ancestorMessageIds, normalizeMessageId, parseMessageIdList, relatedMessageIds, syntheticMessageId, threadKeyOf } from './message-id.js';

describe('Message-ID normalization', () => {
  it('lower-cases, drops the angle brackets and surrounding text, and refuses what is not an id', () => {
    expect(normalizeMessageId('<Abc.123@Example.COM>')).toBe('abc.123@example.com');
    expect(normalizeMessageId('  <x@y.test> (comment)  ')).toBe('x@y.test');
    expect(normalizeMessageId('bare@id.test')).toBe('bare@id.test');
    expect(normalizeMessageId('<a b@y.test>')).toBeNull();
    expect(normalizeMessageId('<>')).toBeNull();
    expect(normalizeMessageId('')).toBeNull();
    expect(normalizeMessageId(undefined)).toBeNull();
    expect(normalizeMessageId(`<${'a'.repeat(600)}@x>`)).toBeNull();
    expect(normalizeMessageId('<a\u0000b@x.test>')).toBeNull();
  });

  it('reads a References list in order, without duplicates, with or without brackets', () => {
    expect(parseMessageIdList('<A@x.test> <b@x.test>\r\n <a@X.test> <c@x.test>')).toEqual(['a@x.test', 'b@x.test', 'c@x.test']);
    expect(parseMessageIdList('one@x.test  two@x.test')).toEqual(['one@x.test', 'two@x.test']);
    expect(parseMessageIdList('')).toEqual([]);
    expect(parseMessageIdList(null)).toEqual([]);
    expect(parseMessageIdList('<ok@x.test> <bad id@x.test>')).toEqual(['ok@x.test']);
  });
});

describe('thread keys (PD-192: References and In-Reply-To, never the subject)', () => {
  it('uses the first References id as the root, else In-Reply-To, else the message\'s own id', () => {
    expect(threadKeyOf({ messageId: 'c@x', inReplyTo: 'b@x', references: ['a@x', 'b@x'] })).toBe('a@x');
    expect(threadKeyOf({ messageId: 'b@x', inReplyTo: 'a@x', references: [] })).toBe('a@x');
    expect(threadKeyOf({ messageId: 'a@x', inReplyTo: null, references: [] })).toBe('a@x');
    expect(threadKeyOf({ messageId: null, inReplyTo: null, references: [] })).toBeNull();
  });

  it('lists the ancestors root first and every related id with the message\'s own last', () => {
    const mail = { messageId: 'd@x', inReplyTo: 'c@x', references: ['a@x', 'b@x'] };
    expect(ancestorMessageIds(mail)).toEqual(['a@x', 'b@x', 'c@x']);
    expect(relatedMessageIds(mail)).toEqual(['a@x', 'b@x', 'c@x', 'd@x']);
    expect(relatedMessageIds({ messageId: 'd@x', inReplyTo: 'b@x', references: ['a@x', 'b@x'] })).toEqual(['a@x', 'b@x', 'd@x']);
  });

  it('gives a message without an id a stable synthetic one derived from its bytes', () => {
    const bytes = new TextEncoder().encode('Subject: x\r\n\r\nbody');
    expect(syntheticMessageId(bytes)).toBe(syntheticMessageId(bytes.slice()));
    expect(syntheticMessageId(bytes)).not.toBe(syntheticMessageId(new TextEncoder().encode('Subject: y\r\n\r\nbody')));
    expect(normalizeMessageId(syntheticMessageId(bytes))).toBe(syntheticMessageId(bytes));
  });
});
