import { describe, expect, it } from 'vitest';
import { DIFF_MAX_CELLS, diffLines } from './history-diff.js';

const ops = (before: string, after: string): string[] => diffLines(before, after).lines.map((l) => `${l.op === 'same' ? ' ' : l.op === 'add' ? '+' : '-'}${l.text}`);

describe('diffLines', () => {
  it('reports identical text as all same lines', () => {
    expect(diffLines('a\nb', 'a\nb')).toEqual({ lines: [{ op: 'same', text: 'a' }, { op: 'same', text: 'b' }], added: 0, removed: 0, approximate: false });
  });

  it('handles an empty side', () => {
    expect(ops('', 'a\nb')).toEqual(['+a', '+b']);
    expect(ops('a', '')).toEqual(['-a']);
    expect(diffLines('', '').lines).toEqual([]);
  });

  it('finds an insertion, a deletion and a change in the middle', () => {
    expect(ops('a\nb\nc', 'a\nx\nb\nc')).toEqual([' a', '+x', ' b', ' c']);
    expect(ops('a\nb\nc', 'a\nc')).toEqual([' a', '-b', ' c']);
    expect(ops('a\nb\nc', 'a\nB\nc')).toEqual([' a', '-b', '+B', ' c']);
  });

  it('keeps the longest common subsequence when blocks move', () => {
    const d = diffLines('1\n2\n3\n4', '2\n3\n4\n1');
    expect(d.added).toBe(1);
    expect(d.removed).toBe(1);
    expect(d.lines.filter((l) => l.op === 'same').map((l) => l.text)).toEqual(['2', '3', '4']);
  });

  it('reconstructs both sides from the plan', () => {
    const before = 'one\ntwo\nthree\nfour\nfive';
    const after = 'one\n2\nthree\nfive\nsix';
    const d = diffLines(before, after);
    expect(d.lines.filter((l) => l.op !== 'add').map((l) => l.text).join('\n')).toBe(before);
    expect(d.lines.filter((l) => l.op !== 'remove').map((l) => l.text).join('\n')).toBe(after);
  });

  it('falls back to a wholesale replacement past the cell budget', () => {
    const side = (prefix: string): string => Array.from({ length: Math.ceil(Math.sqrt(DIFF_MAX_CELLS)) + 5 }, (_, i) => `${prefix}${i}`).join('\n');
    const d = diffLines(`start\n${side('a')}\nend`, `start\n${side('b')}\nend`);
    expect(d.approximate).toBe(true);
    expect(d.lines[0]).toEqual({ op: 'same', text: 'start' });
    expect(d.lines.at(-1)).toEqual({ op: 'same', text: 'end' });
    expect(d.removed).toBe(d.added);
  });
});
