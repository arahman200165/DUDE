import test from 'node:test';
import assert from 'node:assert/strict';
import { groupThreads, normalizeSubject } from '../src/thread-group.mjs';

const m = (messageId, o = {}) => ({ messageId, date: o.date ?? '2026-12-01T10:00:00Z', subject: o.subject ?? 'Plan', inReplyTo: o.inReplyTo, references: o.references });

test('synthetic 5-message thread; reply 4 lacks References (Gmail-style), only In-Reply-To', () => {
  const msgs = [
    m('<a@x>', { date: '2026-12-01T10:00:00Z' }),
    m('<b@x>', { date: '2026-12-01T11:00:00Z', inReplyTo: '<a@x>', references: '<a@x>' }),
    m('<c@x>', { date: '2026-12-01T12:00:00Z', inReplyTo: '<b@x>', references: '<a@x> <b@x>' }),
    m('<d@x>', { date: '2026-12-01T13:00:00Z', inReplyTo: '<c@x>' }), // no References
    m('<e@x>', { date: '2026-12-01T14:00:00Z', inReplyTo: '<d@x>', references: '<a@x> <b@x> <c@x> <d@x>' }),
    m('<other@x>', { subject: 'Unrelated', date: '2026-12-02T10:00:00Z' }),
  ];
  const g = groupThreads(msgs);
  assert.equal(g.length, 2);
  assert.deepEqual(g.find((t) => t.messageIds.includes('<a@x>')).messageIds, ['<a@x>', '<b@x>', '<c@x>', '<d@x>', '<e@x>']);
});

test('arrival order does not matter (reply arrives before parent)', () => {
  const g = groupThreads([m('<b@x>', { inReplyTo: '<a@x>', date: '2026-12-01T11:00:00Z' }), m('<a@x>')]);
  assert.equal(g.length, 1);
  assert.equal(g[0].messageIds.length, 2);
});

test('a reply with no ids at all joins by normalized subject within the window and is flagged heuristic', () => {
  const g = groupThreads([m('<a@x>', { subject: 'Dinner plans' }), { messageId: undefined, subject: 'Re: Dinner plans', date: '2026-12-02T10:00:00Z' }]);
  assert.equal(g.length, 1);
  assert.equal(g[0].heuristic, true);
});

test('same subject outside the window or with different subject does not join', () => {
  const g = groupThreads([m('<a@x>', { subject: 'Dinner' }), { subject: 'Re: Dinner', date: '2027-03-01T00:00:00Z' }, m('<z@x>', { subject: 'Other' })]);
  assert.equal(g.length, 3);
});

test('two threads bridged by one message that references both are merged', () => {
  const g = groupThreads([m('<a@x>'), m('<q@x>', { subject: 'Q' }), m('<j@x>', { references: '<a@x> <q@x>' })]);
  assert.equal(g.length, 1);
});

test('normalizeSubject strips Re/Fwd/Aw prefixes', () => {
  assert.equal(normalizeSubject('RE: Fwd:  Re[2]: Hello  World'), 'hello world');
});
