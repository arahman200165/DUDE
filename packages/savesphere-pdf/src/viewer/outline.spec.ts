import { describe, expect, it } from 'vitest';
import { MARKER_LIMITS, OUTLINE_LIMITS, buildOutline, flattenOutline, groupMarkersByPage, normalizeMarkers, outlineIdForPage, safeHttpUrl, type AnnotationMarker, type DestinationTarget } from './outline.js';

const resolver = async (dest: unknown): Promise<DestinationTarget | null> => {
  if (typeof dest === 'number') return { pageIndex: dest, x: null, y: null, zoom: null, fit: 'Fit' };
  if (dest === 'boom') throw new Error('bad');
  return null;
};

describe('outline tree (Milestone 977)', () => {
  const items = [
    { title: 'One', dest: 0, items: [{ title: ' Nested‮ title ', dest: 2 }] },
    { title: '', dest: 5, items: [] },
    { title: 'Link', dest: null, url: 'https://example.com/x' },
    { title: 'Bad', dest: 'boom', url: 'javascript:alert(1)' },
  ];

  it('builds ids, levels, pages and clean titles, and offers only http(s) links', async () => {
    const tree = await buildOutline(items, resolver);
    expect(tree.map((n) => [n.id, n.title, n.pageIndex, n.url])).toEqual([['0', 'One', 0, null], ['1', '(untitled)', 5, null], ['2', 'Link', null, 'https://example.com/x'], ['3', 'Bad', null, null]]);
    expect(tree[0].children[0]).toMatchObject({ id: '0.0', title: 'Nested title', level: 1, pageIndex: 2 });
    expect(safeHttpUrl('file:///etc/passwd')).toBeNull();
    expect(safeHttpUrl('mailto:a@b.c')).toBeNull();
    expect(safeHttpUrl('http://a.b/c')).toBe('http://a.b/c');
  });

  it('bounds the node count and the depth, and tolerates nonsense', async () => {
    const wide = Array.from({ length: OUTLINE_LIMITS.maxNodes + 50 }, (_, i) => ({ title: `n${i}`, dest: 0 }));
    expect((await buildOutline(wide, resolver)).length).toBe(OUTLINE_LIMITS.maxNodes);
    let deep: { title: string; dest: number; items: unknown[] } = { title: 'leaf', dest: 0, items: [] };
    for (let i = 0; i < 40; i++) deep = { title: `d${i}`, dest: 0, items: [deep] };
    const tree = await buildOutline([deep], resolver);
    let depth = 0;
    for (let node = tree[0]; node; node = node.children[0]) depth++;
    expect(depth).toBe(OUTLINE_LIMITS.maxDepth);
    expect(await buildOutline(null, resolver)).toEqual([]);
    expect(await buildOutline('x' as never, resolver)).toEqual([]);
  });

  it('flattens to the visible rows, honouring collapsed entries, and finds the entry for a page', async () => {
    const tree = await buildOutline(items.slice(0, 2), resolver);
    expect(flattenOutline(tree).map((r) => [r.id, r.level, r.hasChildren, r.expanded])).toEqual([['0', 0, true, true], ['0.0', 1, false, true], ['1', 0, false, true]]);
    expect(flattenOutline(tree, new Set(['0'])).map((r) => r.id)).toEqual(['0', '1']);
    expect(outlineIdForPage(tree, 0)).toBe('0');
    expect(outlineIdForPage(tree, 3)).toBe('0.0');
    expect(outlineIdForPage(tree, 9)).toBe('1');
    expect(outlineIdForPage([], 1)).toBeNull();
  });
});

describe('annotation markers for the panel (Milestone 977)', () => {
  const marker = (id: string, pageIndex: number, kind: AnnotationMarker['kind'] = 'highlight', label = ''): AnnotationMarker => ({ id, pageIndex, kind, label });

  it('drops malformed entries, trims labels and sorts by page, kind and id', () => {
    const out = normalizeMarkers([marker('b', 2), marker('a', 2), marker('c', 0, 'comment', '  a   long\n label '), marker('x', 9), marker('y', -1), { id: 3 } as never, marker('d', 2, 'comment')], 5);
    expect(out.map((m) => [m.pageIndex, m.id])).toEqual([[0, 'c'], [2, 'd'], [2, 'a'], [2, 'b']]);
    expect(out[0].label).toBe('a long label');
  });

  it('bounds the list and groups by page', () => {
    const many = Array.from({ length: MARKER_LIMITS.maxMarkers + 10 }, (_, i) => marker(`m${i}`, i % 3));
    expect(normalizeMarkers(many, 3)).toHaveLength(MARKER_LIMITS.maxMarkers);
    const groups = groupMarkersByPage(normalizeMarkers([marker('a', 1), marker('b', 1), marker('c', 4)], 5));
    expect(groups.map((g) => [g.pageIndex, g.markers.length])).toEqual([[1, 2], [4, 1]]);
  });
});
