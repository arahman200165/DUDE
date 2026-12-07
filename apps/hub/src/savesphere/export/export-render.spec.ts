import { describe, expect, it } from 'vitest';
import { collectionPathOf, renderItemMarkdown } from './export-render.js';
import type { RenderItemInput } from './export-render.js';

const base: RenderItemInput = {
  id: 'item-1', type: 'note', title: 'Hello', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z', pinned: false, archived: false, trashedAt: null,
  needsReview: false, conflictOf: null, tags: [], collections: [], body: 'Body line ^b1\n', attachments: [],
};

describe('item Markdown rendering', () => {
  it('writes a minimal front matter and the body', () => {
    expect(renderItemMarkdown(base)).toBe('---\nid: "item-1"\ntype: note\ntitle: "Hello"\ncreated: "2026-12-01T00:00:00.000Z"\nupdated: "2026-12-02T00:00:00.000Z"\n---\n\nBody line ^b1\n');
  });

  it('adds only the flags that are set, with JSON scalars so every value is valid YAML whatever the text holds', () => {
    const md = renderItemMarkdown({
      ...base, title: 'A "quoted": title\nwith a newline # and ---', pinned: true, archived: true, trashedAt: '2026-12-03T00:00:00.000Z', needsReview: true, conflictOf: 'orig-1',
      tags: ['work', 'a "b"'], collections: ['Projects / Alpha'],
    });
    const front = md.split('\n---\n')[0]!;
    expect(front).toContain('title: "A \\"quoted\\": title\\nwith a newline # and ---"');
    expect(front).toContain('tags: ["work","a \\"b\\""]');
    expect(front).toContain('collections: ["Projects / Alpha"]');
    for (const line of ['pinned: true', 'archived: true', 'trashed: "2026-12-03T00:00:00.000Z"', 'needs_review: true', 'conflict_of: "orig-1"']) expect(front).toContain(line);
    // The title's newline cannot start a second front matter line.
    expect(front.split('\n').filter((l) => l.startsWith('with a newline'))).toEqual([]);
  });

  it('lists attachments with relative, encoded links and marks the trashed ones; a file item has a File section', () => {
    const md = renderItemMarkdown({
      ...base, attachments: [{ name: 'a [b].png', path: 'originals/a (b) é.png', trashed: false }, { name: 'old.txt', path: 'originals/old.txt', trashed: true }],
    });
    expect(md).toContain('\n## Attachments\n\n- [a \\[b\\].png](../originals/a%20%28b%29%20%C3%A9.png)\n- [old.txt](../originals/old.txt) (in the trash)\n');
    expect(md).toContain('Body line ^b1\n\n## Attachments');
    const file = renderItemMarkdown({ ...base, type: 'file', body: '', attachments: [{ name: 'r.pdf', path: 'originals/r.pdf', trashed: false }] });
    expect(file).toContain('type: file');
    expect(file).toContain('---\n\n## File\n\n- [r.pdf](../originals/r.pdf)\n');
  });

  it('puts a blank line before the attachments whatever the body ends with', () => {
    for (const body of ['x', 'x\n', 'x\n\n']) {
      const md = renderItemMarkdown({ ...base, body, attachments: [{ name: 'f', path: 'originals/f', trashed: false }] });
      expect(md).toMatch(/x\n\n## Attachments/);
      expect(md).not.toMatch(/\n\n\n/);
    }
  });
});

describe('collection paths', () => {
  const byId = new Map<string, { name: string; parentId: string | null }>([['a', { name: 'Root', parentId: null }], ['b', { name: 'Child', parentId: 'a' }], ['x', { name: 'X', parentId: 'y' }], ['y', { name: 'Y', parentId: 'x' }]]);
  it('joins names from the root and survives a cycle and an unknown id', () => {
    expect(collectionPathOf('b', byId)).toBe('Root / Child');
    expect(collectionPathOf('a', byId)).toBe('Root');
    expect(collectionPathOf('x', byId)).toBe('Y / X');
    expect(collectionPathOf('missing', byId)).toBe('');
  });
});
