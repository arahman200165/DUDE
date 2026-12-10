import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { mergeText3 } from '@dude-devtools/sync';
import { MirrorEchoGuard, conflictingBlocks, decideMirrorMerge, mirrorBlockKey, mirrorContentHash, normalizeMirrorText, splitMirrorBlocks } from './mirror-merge.js';

const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const decide = (lastWritten: string, doc: string, file: string) => decideMirrorMerge({ lastWritten, doc, file }, mergeText3);

/** A mirror-style body: every paragraph ends in its block id. */
const para = (id: string, text: string): string => `${text} ^${id}`;
const body = (...blocks: string[]): string => `${blocks.join('\n\n')}\n`;
const BASE = body(
  para('a1', 'The quick brown fox jumps over the lazy dog near the old river bank today.'),
  para('b2', 'Second paragraph with several words that can be edited independently of others.'),
  para('c3', 'Third paragraph, short.'),
  '- item one ^d4\n- item two ^e5\n- item three ^f6',
  '```ts\nconst x = 1;\n\nconst y = 2;\n```\n^g7',
  para('h8', 'Last paragraph here.'),
);

describe('normalizeMirrorText', () => {
  it('removes a BOM and CRLF, and reduces the trailing newlines to one', () => {
    expect(normalizeMirrorText('﻿a\r\nb\r\n\r\n\r\n')).toBe('a\nb\n');
    expect(normalizeMirrorText('a\rb')).toBe('a\nb\n');
    expect(normalizeMirrorText('no newline')).toBe('no newline\n');
    expect(normalizeMirrorText('\n\n')).toBe('');
    expect(normalizeMirrorText('')).toBe('');
  });
});

describe('splitMirrorBlocks and block keys', () => {
  it('splits on blank lines but keeps fenced code and math blocks whole', () => {
    const blocks = splitMirrorBlocks(BASE);
    expect(blocks).toHaveLength(6);
    expect(blocks[4]).toBe('```ts\nconst x = 1;\n\nconst y = 2;\n```\n^g7');
    expect(splitMirrorBlocks('$$\na\n\nb\n$$\n^m1\n\nafter\n')).toEqual(['$$\na\n\nb\n$$\n^m1', 'after']);
    expect(splitMirrorBlocks('~~~\nx\n\n```\ny\n~~~\n\nz')).toEqual(['~~~\nx\n\n```\ny\n~~~', 'z']);
    expect(splitMirrorBlocks('unterminated fence\n\n```\nstill code\n\nmore')).toEqual(['unterminated fence', '```\nstill code\n\nmore']);
    expect(splitMirrorBlocks('')).toEqual([]);
  });

  it('keys a block by its first trailing id, else by its normalized text', () => {
    expect(mirrorBlockKey('some text ^abc1')).toBe('i:abc1');
    expect(mirrorBlockKey('- one ^d4\n- two ^e5')).toBe('i:d4');
    expect(mirrorBlockKey('```\ncode\n```\n^g7')).toBe('i:g7');
    expect(mirrorBlockKey('text  with   spaces')).toBe('t:text with spaces');
    expect(mirrorBlockKey('no id here')).toBe('t:no id here');
  });
});

describe('decideMirrorMerge: the simple outcomes', () => {
  it('unchanged when the file equals the document (a stale base does not matter)', () => {
    expect(decide(BASE, 'changed\n', 'changed\n')).toEqual({ kind: 'unchanged' });
    expect(decide(BASE, BASE, BASE)).toEqual({ kind: 'unchanged' });
  });
  it('doc-only when the file still equals the last written text', () => {
    expect(decide(BASE, BASE.replace('Last paragraph', 'Final paragraph'), BASE)).toEqual({ kind: 'doc-only' });
  });
  it('file-only when only the file moved, with the file text', () => {
    const file = BASE.replace('Third paragraph, short.', 'Third paragraph, edited in the editor.');
    expect(decide(BASE, BASE, file)).toEqual({ kind: 'file-only', text: file });
  });
  it('an editor that saves CRLF, a BOM or a different final newline is not an edit', () => {
    expect(decide(BASE, BASE, `﻿${BASE.replace(/\n/g, '\r\n')}\r\n\r\n`)).toEqual({ kind: 'unchanged' });
    expect(decide(BASE, BASE, BASE.trimEnd())).toEqual({ kind: 'unchanged' });
  });
});

describe('decideMirrorMerge: merging', () => {
  it('merges edits to different blocks', () => {
    const doc = BASE.replace('Third paragraph, short.', 'Third paragraph, edited in the app.');
    const file = BASE.replace('Last paragraph here.', 'Last paragraph here, edited in the file.');
    const r = decide(BASE, doc, file);
    expect(r.kind).toBe('merged');
    if (r.kind === 'merged') {
      expect(r.text).toContain('edited in the app.');
      expect(r.text).toContain('edited in the file.');
      expect(r.text).toBe(doc.replace('Last paragraph here.', 'Last paragraph here, edited in the file.'));
    }
  });

  it('merges far-apart word edits inside one block', () => {
    const doc = BASE.replace('quick brown fox', 'QUICK brown fox');
    const file = BASE.replace('old river bank today', 'old river bank tomorrow');
    expect(conflictingBlocks(BASE, doc, file)).toEqual([]);
    const r = decide(BASE, doc, file);
    expect(r).toMatchObject({ kind: 'merged' });
    expect((r as { text: string }).text).toContain('QUICK brown fox');
    expect((r as { text: string }).text).toContain('bank tomorrow');
  });

  it('merges a deleted block on one side with an edit of another block on the other', () => {
    const doc = BASE.replace(`${para('c3', 'Third paragraph, short.')}\n\n`, '');
    const file = BASE.replace('Last paragraph here.', 'Last paragraph here!');
    const r = decide(BASE, doc, file);
    expect(r.kind).toBe('merged');
    expect((r as { text: string }).text).not.toContain('Third paragraph');
    expect((r as { text: string }).text).toContain('here!');
  });

  it('merges a block inserted on each side at different places, and keeps both at the same place', () => {
    const doc = BASE.replace(`${para('c3', 'Third paragraph, short.')}\n\n`, `${para('c3', 'Third paragraph, short.')}\n\nApp paragraph.\n\n`);
    const file = BASE.replace(`${para('h8', 'Last paragraph here.')}`, `${para('h8', 'Last paragraph here.')}\n\nFile paragraph.`);
    const r = decide(BASE, doc, file);
    expect(r.kind).toBe('merged');
    expect((r as { text: string }).text).toContain('App paragraph.');
    expect((r as { text: string }).text).toContain('File paragraph.');
    const sameSpot = decide(BASE, `${BASE}\nApp append.\n`, `${BASE}\nFile append.\n`);
    expect(sameSpot.kind).toBe('merged');
    expect((sameSpot as { text: string }).text).toContain('App append.');
    expect((sameSpot as { text: string }).text).toContain('File append.');
  });

  it('both sides deleting the same block is a merge, not a conflict', () => {
    const gone = BASE.replace(`${para('c3', 'Third paragraph, short.')}\n\n`, '');
    const doc = gone.replace('Last paragraph here.', 'Last app.');
    const file = gone.replace('Second paragraph with', 'Second FILE paragraph with');
    expect(conflictingBlocks(BASE, doc, file)).toEqual([]);
    const r = decide(BASE, doc, file);
    expect(r.kind).toBe('merged');
    expect((r as { text: string }).text).not.toContain('Third paragraph');
  });

  it('edits to different items of one list merge (they do not touch the same words)', () => {
    const doc = BASE.replace('- item one ^d4', '- item ONE ^d4');
    const file = BASE.replace('- item three ^f6', '- item THREE ^f6');
    expect(decide(BASE, doc, file).kind).toBe('merged');
  });
});

describe('decideMirrorMerge: conflicts (mergeText3 alone would fuse these)', () => {
  it('the same words of one block edited differently on both sides', () => {
    const doc = BASE.replace('quick brown fox', 'quick red fox');
    const file = BASE.replace('quick brown fox', 'quick green fox');
    expect(decide(BASE, doc, file)).toEqual({ kind: 'conflict', blocks: [0] });
    // the premise: the plain merge would silently fuse them
    expect([doc, file]).not.toContain(mergeText3(BASE, doc, file));
  });

  it('an edit on one side and a deletion of the same block on the other', () => {
    const doc = BASE.replace('Third paragraph, short.', 'Third paragraph, edited.');
    const file = BASE.replace(`${para('c3', 'Third paragraph, short.')}\n\n`, '');
    expect(decide(BASE, doc, file)).toEqual({ kind: 'conflict', blocks: [2] });
    expect(decide(BASE, file, doc)).toEqual({ kind: 'conflict', blocks: [2] });
  });

  it('a block rewritten on both sides without ids (keys are the text)', () => {
    const plain = body('First plain block.', 'Second plain block.', 'Third plain block.');
    const r = decide(plain, plain.replace('Second plain', 'Second APP'), plain.replace('Second plain block.', 'Second FILE text.'));
    expect(r).toEqual({ kind: 'conflict', blocks: [1] });
  });

  it('a change inside a block that the other side replaced as part of a larger rewrite', () => {
    const doc = BASE.replace(`${para('b2', 'Second paragraph with several words that can be edited independently of others.')}\n\n${para('c3', 'Third paragraph, short.')}`, 'One merged paragraph.');
    const file = BASE.replace('Third paragraph, short.', 'Third paragraph, edited in the file.');
    const r = decide(BASE, doc, file);
    expect(r.kind).toBe('conflict');
  });

  it('an edit inside a fenced code block on both sides', () => {
    const doc = BASE.replace('const x = 1;', 'const x = 100;');
    const file = BASE.replace('const x = 1;', 'const x = 200;');
    expect(decide(BASE, doc, file)).toEqual({ kind: 'conflict', blocks: [4] });
  });

  it('never fuses: nothing a conflict reports is a merged text', () => {
    const doc = BASE.replace('Last paragraph here.', 'Last paragraph APP.');
    const file = BASE.replace('Last paragraph here.', 'Last paragraph FILE.');
    expect(decide(BASE, doc, file).kind).toBe('conflict');
  });

  it('identical edits on both sides are not a conflict', () => {
    const edited = BASE.replace('Last paragraph here.', 'Last paragraph edited.');
    expect(decide(BASE, edited, edited)).toEqual({ kind: 'unchanged' });
    const both = decide(BASE, edited.replace('Third paragraph, short.', 'Third app.'), edited.replace('Second paragraph', 'Second file paragraph'));
    expect(both.kind).toBe('merged');
  });
});

describe('decideMirrorMerge: properties', () => {
  function prng(seed: number): () => number { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2 ** 32; }; }
  const words = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu'.split(' ');
  const sentence = (rnd: () => number, n: number): string => Array.from({ length: n }, () => words[Math.floor(rnd() * words.length)]!).join(' ');

  it('a conflict is symmetric in which side is which, and a merge never loses text a side added', () => {
    const rnd = prng(17);
    let merged = 0;
    let conflicts = 0;
    for (let n = 0; n < 300; n++) {
      const blocks = Array.from({ length: 6 }, (_, i) => para(`p${i}x${n}`, `Block ${i}: ${sentence(rnd, 14)}`));
      const base = body(...blocks);
      const edit = (side: string): string[] => {
        const out = [...blocks];
        const i = Math.floor(rnd() * out.length);
        const op = Math.floor(rnd() * 4);
        if (op === 0) out[i] = out[i]!.replace(/\b[a-z]{4,}\b/, `${side}${n}`);
        else if (op === 1) out.splice(i, 1);
        else if (op === 2) out.splice(i, 0, `Added by ${side}: ${sentence(rnd, 4)}`);
        else out[i] = `${out[i]!.replace(/ \^\S+$/, '')} tail ${side} ^${/\^(\S+)$/.exec(out[i]!)![1]}`;
        return out;
      };
      const doc = body(...edit('APP'));
      const file = body(...edit('FILE'));
      const ab = decide(base, doc, file);
      const ba = decide(base, file, doc);
      expect(ab.kind === 'conflict').toBe(ba.kind === 'conflict');
      if (ab.kind === 'conflict') conflicts++;
      if (ab.kind === 'merged' || ab.kind === 'file-only' || ab.kind === 'doc-only') {
        merged++;
        const text = ab.kind === 'doc-only' ? doc : ab.text;
        for (const marker of [`APP${n}`, `Added by APP`, `tail APP`]) if (doc.includes(marker) && !base.includes(marker)) expect(text).toContain(marker);
        for (const marker of [`FILE${n}`, `Added by FILE`, `tail FILE`]) if (file.includes(marker) && !base.includes(marker)) expect(text).toContain(marker);
      }
    }
    expect(merged).toBeGreaterThan(50);
    expect(conflicts).toBeGreaterThan(5);
  });
});

describe('echo suppression', () => {
  it('hashes the exact bytes of what was written', () => {
    const h = mirrorContentHash('a\r\nb', sha256Hex);
    expect(h).toBe(createHash('sha256').update('a\r\nb').digest('hex'));
    expect(mirrorContentHash('a\nb', sha256Hex)).not.toBe(h);
    expect(mirrorContentHash('café', sha256Hex)).toBe(createHash('sha256').update('café', 'utf8').digest('hex'));
  });

  it('recognizes the watcher events of its own write (as many as arrive) and never a real edit', () => {
    const guard = new MirrorEchoGuard();
    const written = 'Note [a1].md';
    guard.recordWrite(written, mirrorContentHash('body\n', sha256Hex));
    expect(guard.isEcho(written, mirrorContentHash('body\n', sha256Hex))).toBe(true);
    expect(guard.isEcho(written, mirrorContentHash('body\n', sha256Hex))).toBe(true);
    expect(guard.isEcho(written, mirrorContentHash('body edited\n', sha256Hex))).toBe(false);
    expect(guard.isEcho('other.md', mirrorContentHash('body\n', sha256Hex))).toBe(false);
    guard.recordWrite(written, mirrorContentHash('body 2\n', sha256Hex));
    expect(guard.isEcho(written, mirrorContentHash('body\n', sha256Hex))).toBe(false);
    expect(guard.lastHash(written)).toBe(mirrorContentHash('body 2\n', sha256Hex));
  });

  it('follows a rename and forgets a path', () => {
    const guard = new MirrorEchoGuard();
    guard.recordWrite('a.md', 'h1');
    guard.rename('a.md', 'b.md');
    expect(guard.isEcho('a.md', 'h1')).toBe(false);
    expect(guard.isEcho('b.md', 'h1')).toBe(true);
    guard.rename('missing.md', 'x.md');
    expect(guard.size).toBe(1);
    guard.forget('b.md');
    expect(guard.size).toBe(0);
  });
});
