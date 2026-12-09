import { describe, expect, it } from 'vitest';
import {
  MIRROR_FRONT_MATTER_MAX_BYTES, composeMirrorFile, emitMirrorFrontMatter, frontMatterToOps, parseMirrorFrontMatter, splitMirrorFile, yamlQuote,
} from './mirror-frontmatter.js';
import type { MirrorFrontMatterFields, MirrorItemState, MirrorNotebookRef } from './mirror-frontmatter.js';

const ID = '01926b8e-1234-7abc-8def-0123456789ab';
const fields = (extra: Partial<MirrorFrontMatterFields> = {}): MirrorFrontMatterFields => ({
  savesphereId: ID, type: 'note', title: 'My note', tags: ['work', 'ideas'], notebooks: ['Work'], created: '2026-12-01T10:00:00.000Z', updated: '2026-12-02T11:30:00.000Z', ...extra,
});
const parsedOf = (raw: string) => {
  const r = parseMirrorFrontMatter(raw);
  if (!r.ok) throw new Error(`refused: ${r.reason}`);
  return r;
};

describe('emitMirrorFrontMatter', () => {
  it('writes the canonical block', () => {
    expect(emitMirrorFrontMatter(fields())).toBe([
      `savesphere_id: ${ID}`, 'type: note', 'title: "My note"', 'tags:', '  - "work"', '  - "ideas"', 'notebooks:', '  - "Work"', 'created: 2026-12-01T10:00:00.000Z', 'updated: 2026-12-02T11:30:00.000Z',
    ].join('\n'));
  });

  it('writes empty lists as [] and the url of a bookmark', () => {
    const raw = emitMirrorFrontMatter(fields({ type: 'bookmark', tags: [], notebooks: [], url: 'https://example.test/a?b=1&c="2"' }));
    expect(raw).toContain('tags: []\nnotebooks: []');
    expect(raw).toContain('url: "https://example.test/a?b=1&c=\\"2\\""');
    expect(parsedOf(raw).fields.url).toBe('https://example.test/a?b=1&c="2"');
  });

  it('quotes hostile titles so they read back exactly', () => {
    for (const title of ['plain', 'colon: here', '# not a comment', '- dash', '"quoted"', "it's", 'back\\slash', 'multi\nline\ttab', 'a: b #c', '[x]', '{y}', '&anchor', '*alias', '!tag', '| pipe', '> fold', '\u2028sep', 'café 😀', 'null', 'true', '123', '~', '---', '...', '']) {
      const raw = emitMirrorFrontMatter(fields({ title: title.length === 0 ? 'x' : title }));
      const back = parsedOf(raw);
      if (title.length === 0) continue;
      const wanted = /[\n\t\u2028]/.test(title) ? null : title;
      if (wanted === null) expect(back.invalidKeys).toContain('title');
      else expect(back.fields.title).toBe(title);
      expect(raw.split('\n').some((l) => /^(?:---|\.\.\.)\s*$/.test(l))).toBe(false);
    }
  });

  it('keeps unknown keys, comments and order, rewrites known keys in place and appends a missing one', () => {
    const previous = [
      '# my comment', 'aliases: [a, b]', `savesphere_id: ${ID}`, 'title: "Old"', '', '# about tags', 'tags: [old]', 'cssclass: wide', 'multi: |', '  block line 1', '  block line 2', 'type: note',
    ].join('\n');
    const next = emitMirrorFrontMatter(fields({ title: 'New title' }), previous);
    expect(next).toBe([
      '# my comment', 'aliases: [a, b]', `savesphere_id: ${ID}`, 'title: "New title"', '', '# about tags', 'tags:', '  - "work"', '  - "ideas"', 'cssclass: wide', 'multi: |', '  block line 1', '  block line 2', 'type: note',
      'notebooks:', '  - "Work"', 'created: 2026-12-01T10:00:00.000Z', 'updated: 2026-12-02T11:30:00.000Z',
    ].join('\n'));
    // a second emit over the first is a fixpoint
    expect(emitMirrorFrontMatter(fields({ title: 'New title' }), next)).toBe(next);
  });

  it('drops a url that no longer applies and keeps the comment above it', () => {
    const previous = `savesphere_id: ${ID}\n# the link\nurl: "https://old.test"\ntype: note`;
    const next = emitMirrorFrontMatter(fields({ url: null }), previous);
    expect(next).toContain('# the link');
    expect(next).not.toContain('url:');
  });

  it('starts fresh when the previous block is not a readable one (nothing unsafe is carried forward)', () => {
    const hostile = `savesphere_id: ${ID}\nbase: &a\n  x: 1\nmerge:\n  <<: *a`;
    expect(emitMirrorFrontMatter(fields(), hostile)).toBe(emitMirrorFrontMatter(fields()));
  });
});

describe('parseMirrorFrontMatter', () => {
  it('reads what it emits, field for field', () => {
    const p = parsedOf(emitMirrorFrontMatter(fields({ tags: ['a b', 'c-d'], notebooks: ['Work', 'Café'] })));
    expect(p).toEqual({ ok: true, fields: { savesphereId: ID, type: 'note', title: 'My note', tags: ['a b', 'c-d'], notebooks: ['Work', 'Café'], created: '2026-12-01T10:00:00.000Z', updated: '2026-12-02T11:30:00.000Z' }, invalidKeys: [], invalidTags: [] });
  });

  it('reads hand-written front matter: plain scalars, single quotes, flow and block lists, comments, CRLF', () => {
    const p = parsedOf([
      `savesphere_id: ${ID}  # the id`, "title: 'It''s mine'", 'tags: [Work, "Ideas big", \'x\']', 'notebooks:', '  - Work   # one', '- Home', 'type: bookmark', 'url: https://a.test/x', '',
    ].join('\r\n'));
    expect(p.fields).toMatchObject({ savesphereId: ID, title: "It's mine", tags: ['work', 'ideas big', 'x'], notebooks: ['Work', 'Home'], type: 'bookmark', url: 'https://a.test/x' });
  });

  it('normalizes and de-duplicates tags and reports the unusable ones', () => {
    const p = parsedOf('tags: [" #Work ", work, WORK, "a,b", ""]');
    expect(p.fields.tags).toEqual(['work']);
    expect(p.invalidTags).toEqual(['a,b']);
  });

  it('refuses a malformed known value without refusing the block', () => {
    const p = parsedOf(['title: "unterminated', 'tags: [a, [nested]]', 'savesphere_id: no', 'type: spaceship', 'notebooks: not a list', `created: ${'9'.repeat(100)}`, 'url: "x"'].join('\n'));
    expect(p.invalidKeys.sort()).toEqual(['created', 'notebooks', 'savesphere_id', 'tags', 'title', 'type'].sort());
    expect(p.fields).toEqual({ url: 'x' });
  });

  describe('hostile input', () => {
    const refused = (raw: string, reason: string): void => {
      const r = parseMirrorFrontMatter(raw);
      expect(r).toEqual({ ok: false, reason });
    };
    it('refuses anchors, aliases, tags, the merge key and directives anywhere', () => {
      refused('a: &x 1\nb: *x', 'unsupported-syntax');
      refused('title: *x', 'unsupported-syntax');
      refused('title: !!str x', 'unsupported-syntax');
      refused('tags:\n  - &t one\n  - *t', 'unsupported-syntax');
      refused('tags:\n- *t', 'unsupported-syntax');
      refused('base: {a: 1}\n<<: *base', 'unsupported-syntax');
      refused('<<: {a: 1}', 'unsupported-syntax');
      refused('%TAG ! tag:x,2000:\ntitle: x', 'unsupported-syntax');
    });
    it('refuses tab indentation, stray top-level lines and indentation before the first key', () => {
      refused('tags:\n\t- a', 'unsupported-syntax');
      refused('just some text', 'unsupported-syntax');
      refused('? complex key\n: value', 'unsupported-syntax');
      refused('  indented: 1', 'unsupported-syntax');
      refused('- orphan', 'unsupported-syntax');
    });
    it('refuses duplicate known keys', () => {
      refused('title: a\ntitle: b', 'duplicate-key');
      expect(parseMirrorFrontMatter('custom: 1\ncustom: 2').ok).toBe(true);
    });
    it('refuses over-large blocks, too many lines and over-long lines', () => {
      refused(`note: ${'x'.repeat(MIRROR_FRONT_MATTER_MAX_BYTES)}`, 'too-large');
      refused(Array.from({ length: 501 }, (_, i) => `k${i}: 1`).join('\n'), 'too-large');
      refused(`k: ${'y'.repeat(4001)}`, 'too-large');
      refused(`k: ${'日'.repeat(22_000)}`, 'too-large');
    });
    it('limits list sizes and value lengths, and rejects control characters', () => {
      expect(parsedOf(`tags: [${Array.from({ length: 101 }, (_, i) => `t${i}`).join(', ')}]`).invalidKeys).toEqual(['tags']);
      expect(parsedOf(`title: "${'x'.repeat(301)}"`).invalidKeys).toEqual(['title']);
      expect(parsedOf('title: "a\\u0000b"').invalidKeys).toEqual(['title']);
      expect(parsedOf('title: "bad \\q escape"').invalidKeys).toEqual(['title']);
      expect(parsedOf('title: "lone \\ud800"').invalidKeys).toEqual(['title']);
    });
    it('does not execute or expand anything: a billion-laughs shape is refused at the first alias', () => {
      refused('a: &a [x, x]\nb: &b [*a, *a]\nc: &c [*b, *b]\ntitle: *c', 'unsupported-syntax');
    });
    it('a hostile value in an unknown key is preserved verbatim, never interpreted', () => {
      const raw = `savesphere_id: ${ID}\nnote: "&not an anchor, just text"\nstyle: |\n  *star # hash\n`;
      const p = parsedOf(raw);
      expect(p.fields.savesphereId).toBe(ID);
      expect(emitMirrorFrontMatter(fields(), raw)).toContain('note: "&not an anchor, just text"\nstyle: |\n  *star # hash');
    });
    it('never throws on random garbage', () => {
      let seed = 5;
      const rnd = (): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32; };
      const pieces = ['title', ': ', '"', "'", '[', ']', ',', '\n', '  - ', '- ', '#', '&', '*', '!', '<<', '\t', '\\', '\\u', 'x', '|', '>', '{', '}', '\r\n', '%'];
      for (let i = 0; i < 800; i++) {
        const text = Array.from({ length: 1 + Math.floor(rnd() * 40) }, () => pieces[Math.floor(rnd() * pieces.length)]!).join('');
        expect(() => parseMirrorFrontMatter(text)).not.toThrow();
        expect(() => emitMirrorFrontMatter(fields(), text)).not.toThrow();
      }
    });
  });
});

describe('splitMirrorFile and composeMirrorFile', () => {
  it('compose then split is the identity for a body and its raw front matter', () => {
    const raw = emitMirrorFrontMatter(fields());
    const file = composeMirrorFile(raw, 'First paragraph ^a1\n\nSecond ^a2\n');
    expect(file).toBe(`---\n${raw}\n---\n\nFirst paragraph ^a1\n\nSecond ^a2\n`);
    expect(splitMirrorFile(file)).toEqual({ frontMatterRaw: raw, body: 'First paragraph ^a1\n\nSecond ^a2\n' });
  });
  it('handles an empty body, no front matter, a BOM, CRLF and a missing closing fence', () => {
    expect(composeMirrorFile('a: 1', '')).toBe('---\na: 1\n---\n');
    expect(splitMirrorFile('---\na: 1\n---\n')).toEqual({ frontMatterRaw: 'a: 1', body: '' });
    expect(composeMirrorFile(null, 'body\n')).toBe('body\n');
    expect(composeMirrorFile('a: 1\n---\nb: 2', 'body\n')).toBe('body\n');
    expect(splitMirrorFile('plain\n')).toEqual({ frontMatterRaw: null, body: 'plain\n' });
    expect(splitMirrorFile('﻿---\r\na: 1\r\n---\r\n\r\nbody\r\n')).toEqual({ frontMatterRaw: 'a: 1', body: 'body\r\n' });
    expect(splitMirrorFile('---\na: 1\nno closing fence\n').frontMatterRaw).toBeNull();
  });
});

describe('frontMatterToOps', () => {
  const work = '0192aaaa-0000-7000-8000-000000000001';
  const home = '0192aaaa-0000-7000-8000-000000000002';
  const work2 = '0192aaaa-0000-7000-8000-000000000003';
  const books: MirrorNotebookRef[] = [{ id: work, name: 'Work' }, { id: home, name: 'Home' }, { id: work2, name: 'work' }, { id: 'coll1', name: 'Reading', kind: 'collection' }];
  const current = (extra: Partial<MirrorItemState> = {}): MirrorItemState => ({ itemId: ID, revision: 4, title: 'My note', tags: ['work', 'ideas'], collectionIds: [work, 'coll1'], ...extra });
  const ops = (raw: string, state = current()) => frontMatterToOps(parsedOf(raw).fields, state, books);

  it('no change gives no operation', () => {
    const c = ops(emitMirrorFrontMatter(fields()));
    expect(c).toEqual({ ops: [], unresolvedNotebooks: [], ambiguousNotebooks: [], ignoredReadOnly: [], idMismatch: false });
  });

  it('a changed title is one item.update with the revision it was based on', () => {
    expect(ops(emitMirrorFrontMatter(fields({ title: 'Renamed' }))).ops).toEqual([{ type: 'item.update', id: ID, basedOnRevision: 4, patch: { title: 'Renamed' } }]);
  });

  it('adds and removes tags', () => {
    const c = ops(emitMirrorFrontMatter(fields({ tags: ['ideas', 'new tag'] })));
    expect(c.ops).toEqual([{ type: 'tag.add', itemId: ID, name: 'new tag' }, { type: 'tag.remove', itemId: ID, name: 'work' }]);
    expect(ops(emitMirrorFrontMatter(fields({ tags: [] }))).ops.map((o) => o.type)).toEqual(['tag.remove', 'tag.remove']);
  });

  it('a missing tags or notebooks line means unchanged, not remove all', () => {
    const c = ops(`savesphere_id: ${ID}\ntitle: "My note"`);
    expect(c.ops).toEqual([]);
  });

  it('changes notebooks by name, leaving plain collections alone', () => {
    const c = ops(emitMirrorFrontMatter(fields({ notebooks: ['Home'] })));
    expect(c.ops).toEqual([{ type: 'member.add', itemId: ID, collectionId: home }, { type: 'member.remove', itemId: ID, collectionId: work }]);
    expect(ops(emitMirrorFrontMatter(fields({ notebooks: [] }))).ops).toEqual([{ type: 'member.remove', itemId: ID, collectionId: work }]);
  });

  it('prefers the notebook the item is in when a name is ambiguous, and reports an ambiguity it cannot settle', () => {
    expect(ops('notebooks: ["Work"]').ops).toEqual([]);
    const c = ops('notebooks: ["work"]', current({ collectionIds: [home] }));
    expect(c.ops).toEqual([{ type: 'member.add', itemId: ID, collectionId: work2 }, { type: 'member.remove', itemId: ID, collectionId: home }]);
    const dup: MirrorNotebookRef[] = [{ id: work, name: 'Twin' }, { id: work2, name: 'Twin' }];
    const amb = frontMatterToOps({ notebooks: ['Twin'] }, current({ collectionIds: [home] }), [...dup, { id: home, name: 'Home' }]);
    expect(amb.ambiguousNotebooks).toEqual(['Twin']);
    expect(amb.ops).toEqual([]);
  });

  it('an unknown notebook name adds nothing and removes nothing (a typo must not drop the item out of its notebook)', () => {
    const c = ops('notebooks: ["Wrk", "Home"]');
    expect(c.unresolvedNotebooks).toEqual(['Wrk']);
    expect(c.ops).toEqual([{ type: 'member.add', itemId: ID, collectionId: home }]);
  });

  it('reports a read-only edit without applying it, and refuses another item\'s id', () => {
    const c = ops(emitMirrorFrontMatter(fields({ type: 'bookmark', updated: '2030-01-01T00:00:00.000Z', url: 'https://x.test' })), current({ readOnly: { type: 'note', created: '2026-12-01T10:00:00.000Z', updated: '2026-12-02T11:30:00.000Z', url: 'https://y.test' } }));
    expect(c.ignoredReadOnly).toEqual(['type', 'updated', 'url']);
    expect(c.ops).toEqual([]);
    const other = frontMatterToOps({ savesphereId: '01926b8e-9999-7abc-8def-0123456789ab', title: 'Hijack', tags: [] }, current(), books);
    expect(other).toMatchObject({ idMismatch: true, ops: [] });
  });

  it('ignores a blank title', () => {
    expect(frontMatterToOps({ title: '   ' }, current(), books).ops).toEqual([]);
  });

  it('only produces operations of the existing vocabulary', () => {
    const all = ops(emitMirrorFrontMatter(fields({ title: 'T2', tags: ['z'], notebooks: ['Home'] }))).ops.map((o) => o.type);
    for (const type of all) expect(['item.update', 'tag.add', 'tag.remove', 'member.add', 'member.remove']).toContain(type);
  });
});

describe('yamlQuote', () => {
  it('escapes quotes, backslashes, controls and unsafe separators', () => {
    expect(yamlQuote('a"b\\c\nd\u0001e\u2028f\ud800')).toBe('"a\\"b\\\\c\\nd\\u0001e\\u2028f\\ufffd"');
  });
});
