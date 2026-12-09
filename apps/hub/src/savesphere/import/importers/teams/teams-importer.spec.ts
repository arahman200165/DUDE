import { afterEach, describe, expect, it } from 'vitest';
import { zipSync } from 'fflate';
import { IMPORTER_FIXTURES, importerWorld } from '../importer-fixtures.js';
import type { ImporterWorld } from '../importer-fixtures.js';
import { isoOf, parseTeamsExport } from './teams-export.js';
import { renderTeamsConversation } from './teams-render.js';
import { teamsExportJson } from '../../graph/graph-fixtures.js';

/**
 * The Microsoft Teams importer (32-SS3, Milestone 918, PD-197 importer 5): the tolerant parse of a personal account's data export (pure), the Markdown rendering of a conversation (pure), then the importer through
 * the real pipeline for the export upload: one note per conversation, links as bookmarks, an appended export as a new version, hostile JSON and the privacy rule. The work or school self-chat through Graph is
 * specced with the engine (`graph/graph-import.spec.ts`). Every conversation here is invented.
 */
const KIND = 'teams';
const fixture = IMPORTER_FIXTURES.find((f) => f.kind === KIND)!;
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const worlds: ImporterWorld[] = [];
const open = (): ImporterWorld => { const w = importerWorld(); worlds.push(w); return w; };
afterEach(() => { for (const w of worlds.splice(0)) w.close(); });

describe('the personal Teams export parse', () => {
  it('reads the conversation list under any capitalisation, oldest first, skipping call and membership events', () => {
    const conversations = parseTeamsExport(JSON.parse(new TextDecoder().decode(teamsExportJson())))!;
    expect(conversations.map((c) => c.name)).toEqual(['Weekend plans', 'Reading list']);
    const first = conversations[0]!;
    expect(first.messages.map((m) => [m.sender, m.at])).toEqual([['Alice', '2024-03-12T08:30:00.000Z'], ['Bob', '2024-03-12T09:30:00.000Z']]);
    expect(first.skipped).toBe(1);
    expect(parseTeamsExport({ Conversations: [{ ID: 'c1', MessageList: [{ ORIGINALARRIVALTIME: '2024-01-02T03:04:05Z', messagetype: 'Text', content: 'x' }] }] })![0]!.messages).toHaveLength(1);
    expect(parseTeamsExport([{ id: 'c2', messages: [{ createdTime: 1710230000, messageType: 'Text', content: 'y' }] }])![0]!.messages[0]!.at).toBe('2024-03-12T07:53:20.000Z');
  });

  it('sorts messages by time, keeps a message with no time right after the message before it in the file, and never takes an address for a sender', () => {
    const [conversation] = parseTeamsExport({ conversations: [{ id: 'c', MessageList: [
      { id: 'b', originalarrivaltime: '2024-03-12T10:00:00Z', messagetype: 'Text', content: 'second', from: '8:orgid:1234-abcd' },
      { id: 'a', originalarrivaltime: '2024-03-12T09:00:00Z', messagetype: 'Text', content: 'first', from: { user: { displayName: 'Dana' } } },
      { id: 'c', messagetype: 'Text', content: 'third, no time', from: 'Eve' },
    ] }] })!;
    // The file lists second, first, then a message with no time: that one stays right after "first".
    expect(conversation!.messages.map((m) => m.text)).toEqual(['first', 'third, no time', 'second']);
    expect(conversation!.messages.map((m) => m.sender)).toEqual(['Dana', 'Eve', null]);
  });

  it('is tolerant of hostile JSON: wrong types, missing fields, absurd numbers and bounded lists never throw', () => {
    expect(parseTeamsExport(null)).toBeNull();
    expect(parseTeamsExport('x')).toBeNull();
    expect(parseTeamsExport(42)).toBeNull();
    expect(parseTeamsExport({ conversations: 'nope' })).toBeNull();
    expect(parseTeamsExport({ conversations: [null, 5, 'x', [], { id: 7 }, { id: 'ok' }, { id: 'ok2', MessageList: 'no' }] })).toEqual([]);
    const messy = parseTeamsExport({ conversations: [{ id: 'c', displayName: { not: 'a string' }, MessageList: [null, 1, 'x', [], {}, { content: 5 }, { content: '', messagetype: 'Text' }, { content: 'real', messagetype: 'Text', originalarrivaltime: 'not a date' }, { content: 'far', messagetype: 'Text', originalarrivaltime: '9999-01-01T00:00:00Z' }, { content: 'inf', messagetype: 'Text', createdTime: Infinity }] }] })!;
    expect(messy[0]!.name).toBeNull();
    expect(messy[0]!.messages.map((m) => [m.text, m.at])).toEqual([['real', null], ['far', null], ['inf', null]]);
    expect(isoOf('2024-03-12T08:30:00Z')).toBe('2024-03-12T08:30:00.000Z');
    expect(isoOf(Number.NaN)).toBeNull();
    expect(isoOf('x'.repeat(100))).toBeNull();
    expect(isoOf(-1)).toBeNull();
    const huge = parseTeamsExport({ conversations: Array.from({ length: 6000 }, (_, i) => ({ id: `c${i}`, MessageList: [] })) })!;
    expect(huge).toHaveLength(5000);
  });
});

describe('the conversation text', () => {
  it('is oldest first with one section per day, escapes every character of a plain message and keeps a message to one paragraph', async () => {
    const text = await renderTeamsConversation([
      { id: '1', at: '2024-03-12T08:30:00.000Z', sender: 'Al*ice', html: null, text: '# not a heading\n- not a list\n<script>alert(1)</script> [x](javascript:alert(2))', attachments: [] },
      { id: '2', at: '2024-03-13T09:00:00.000Z', sender: 'Bob', html: '<p>Hello <b>there</b></p><ul><li>x</li></ul><img itemtype="http://schema.skype.com/Emoji" alt="🙂"/>', text: null, attachments: [{ name: 'a [b].pdf', url: 'https://files.example.test/a(b).pdf' }, { name: 'local', url: 'file:///etc/passwd' }] },
    ]);
    expect(text.markdown.indexOf('## 2024-03-12')).toBeLessThan(text.markdown.indexOf('## 2024-03-13'));
    // After the time and the name a "#" is mid-line text; the next line's marker is escaped.
    expect(text.markdown).toContain('08:30 **Al\\*ice**: # not a heading\\\n\\- not a list\\\n\\<script\\>');
    expect(text.markdown).not.toMatch(/^# /m);
    expect(text.markdown).not.toMatch(/^- not/m);
    expect(text.markdown).toContain('\\<script\\>');
    // The brackets are escaped, so it is text, not a link.
    expect(text.markdown).not.toMatch(/(?<!\\)\]\(javascript:/);
    expect(text.markdown).toContain('Hello **there**');
    expect(text.markdown).toContain('🙂');
    expect(text.markdown).toContain('attachment: [a \\[b\\].pdf](https://files.example.test/a%28b%29.pdf)');
    expect(text.markdown).toContain('attachment: local');
    expect(text.markdown).not.toContain('file://');
    expect(text.count).toBe(2);
    expect([text.firstAt, text.lastAt]).toEqual(['2024-03-12T08:30:00.000Z', '2024-03-13T09:00:00.000Z']);
  });

  it('collects each address once (normalized) and counts a message the pre-scan refuses as unreadable', async () => {
    const text = await renderTeamsConversation([
      { id: '1', at: null, sender: null, html: '<a href="https://example.test/a?utm_source=x">a</a> <a href="https://example.test/a">again</a> <a href="mailto:x@example.test">mail</a>', text: null, attachments: [] },
      { id: '2', at: null, sender: null, html: '<div>'.repeat(450) + 'deep' + '</div>'.repeat(450), text: null, attachments: [] },
      { id: '3', at: null, sender: null, html: null, text: 'see https://example.test/a and https://example.test/b.', attachments: [] },
    ]);
    expect([...text.links.keys()].sort()).toEqual(['https://example.test/a', 'https://example.test/b']);
    expect(text.unreadable).toBe(1);
    expect(text.count).toBe(2);
  });
});

describe('the Teams importer through the pipeline', () => {
  it('commits one note per conversation, links as bookmarks, and an appended export as a new version of the same note', async () => {
    const w = open();
    const id = await w.previewed(KIND, fixture.build(), fixture.fileName);
    expect(w.run(id)).toMatchObject({ state: 'previewed', staged: { items: 4 } });
    expect(w.run(id).warnings.map((x) => x.code)).toEqual(['entry-skipped']);
    await w.commit(id);
    expect(w.titles()).toEqual(expect.arrayContaining(['Microsoft Teams: Weekend plans', 'Microsoft Teams: Reading list']));
    const text = w.textOf(w.itemByTitle('Microsoft Teams: Weekend plans').id);
    expect(text.indexOf('Look at')).toBeLessThan(text.indexOf('Sounds good'));
    expect(text).toContain('**Alice**');
    expect((w.fx.rows('SELECT normalized_url AS url FROM bookmarks ORDER BY normalized_url') as Array<{ url: string }>).map((b) => b.url)).toEqual(['https://example.test/book', 'https://example.test/trail']);

    const again = await w.previewed(KIND, fixture.build(), fixture.fileName);
    expect(w.service.preview(again).plan).toEqual({ create: 0, newVersion: 0, unchanged: 4 });
    const changed = await w.previewed(KIND, fixture.buildChanged(), fixture.fileName);
    expect(w.service.preview(changed).plan).toEqual({ create: 0, newVersion: 1, unchanged: 3 });
    await w.commit(changed);
    expect(w.titles().filter((t) => t === 'Microsoft Teams: Weekend plans')).toHaveLength(1);
    expect(w.textOf(w.itemByTitle('Microsoft Teams: Weekend plans').id)).toContain('bring water');
  });

  it('reads the export from a ZIP too (only its .json entries) and warns, never throws, for hostile files', async () => {
    const w = open();
    const zip = zipSync({ 'export/messages.json': teamsExportJson(), 'export/readme.txt': utf8('hello'), 'export/other.json': utf8('{"unrelated": true}') });
    const ok = await w.previewed(KIND, zip, 'teams-export.zip');
    expect(w.run(ok)).toMatchObject({ state: 'previewed', staged: { items: 4 } });
    for (const [name, bytes] of [['broken.json', utf8('{"conversations": [')], ['string.json', utf8('"just a string"')], ['null.json', utf8('null')], ['deep.json', utf8('['.repeat(5000) + ']'.repeat(5000))]] as const) {
      const id = await w.previewed(KIND, bytes, name);
      const run = w.run(id);
      // Either it was refused with a closed reason, or it staged nothing and said why: never an exception.
      expect(run.state === 'failed' || (run.state === 'previewed' && run.staged.items === 0 && run.warnings.length > 0)).toBe(true);
    }
  });

  it('is not fooled by a forged Graph snapshot: a wrong manifest is a warning, and what it carries is bounded like any export', async () => {
    const w = open();
    const forged = zipSync({ 'graph/manifest.json': utf8(JSON.stringify({ v: 2, kind: 'teams', account: 'work', accountRef: 'zz' })), 'graph/messages.json': utf8('[]') });
    const id = await w.previewed(KIND, forged, 'forged.zip');
    expect(w.run(id)).toMatchObject({ state: 'previewed', staged: { items: 0 } });
    expect(w.run(id).warnings.map((x) => x.code)).toContain('entry-unreadable');
  });

  it('keeps names, text and addresses out of warnings, the run view and audit rows', async () => {
    const w = open();
    const id = await w.previewed(KIND, fixture.build(), fixture.fileName);
    await w.commit(id);
    const everything = JSON.stringify([w.run(id), w.service.report(id), w.fx.outbox()]);
    for (const secret of ['Alice', 'Sounds good', 'example.test', 'Weekend plans', 'Pragmatic']) expect(everything).not.toContain(secret);
  });
});
