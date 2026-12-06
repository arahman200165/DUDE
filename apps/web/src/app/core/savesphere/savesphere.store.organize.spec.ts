import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { SaveSphereError } from './savesphere.port';
import { SaveSphereStore } from './savesphere.store';
import { SAVESPHERE } from './savesphere.token';
import { collection, createFakeSaveSpherePort, item, link, tag, treeNode } from './testing/fake-savesphere-port';

const setup = (overrides: Parameters<typeof createFakeSaveSpherePort>[0] = {}) => {
  const port = createFakeSaveSpherePort(overrides);
  TestBed.configureTestingModule({ providers: [{ provide: SAVESPHERE, useValue: port }] });
  return { port, store: TestBed.inject(SaveSphereStore) };
};

const TREE = [treeNode('a', [treeNode('b', [], { parentId: 'a' }), treeNode('c', [], { parentId: 'a' })]), treeNode('d')];

describe('SaveSphereStore collections (Milestone 872)', () => {
  it('keeps the tree and the flat options from one load', async () => {
    const { store } = setup({ collectionTree: vi.fn(async () => ({ collections: TREE })) });
    await store.loadFacets();
    expect(store.collectionTree().map((n) => n.id)).toEqual(['a', 'd']);
    expect(store.collections().map((o) => o.path)).toEqual(['A', 'A / B', 'A / C', 'D']);
  });

  it('creates a notebook or a collection through the port, then reloads the tree and says so', async () => {
    const { port, store } = setup({ collectionTree: vi.fn(async () => ({ collections: TREE })) });
    await store.loadFacets();
    expect(await store.createCollection('  Ideas ', null)).toBeNull();
    expect(port.createCollection).toHaveBeenCalledWith({ name: 'Ideas', parentId: null });
    expect(port.collectionTree).toHaveBeenCalledTimes(2);
    expect(store.notice()).toEqual({ kind: 'info', text: 'Created the notebook "Ideas".' });
    expect(await store.createCollection('Sub', 'a')).toBeNull();
    expect(port.createCollection).toHaveBeenLastCalledWith({ name: 'Sub', parentId: 'a' });
  });

  it('refuses an empty name and a child past the depth limit before asking the Hub', async () => {
    let deep = treeNode('n8');
    for (let level = 7; level >= 1; level--) deep = treeNode(`n${level}`, [deep]);
    const { port, store } = setup({ collectionTree: vi.fn(async () => ({ collections: [deep] })) });
    await store.loadFacets();
    expect(await store.createCollection('   ', null)).toBe('Give it a name.');
    expect(await store.createCollection('x', 'n8')).toContain('at most 8 levels');
    expect(await store.renameCollection('a', '')).toBe('Give it a name.');
    expect(port.createCollection).not.toHaveBeenCalled();
    expect(port.updateCollection).not.toHaveBeenCalled();
  });

  it('answers the Hub refusal of a move as a fixed sentence and leaves the tree alone', async () => {
    const { port, store } = setup({
      collectionTree: vi.fn(async () => ({ collections: TREE })),
      updateCollection: vi.fn(async () => { throw new SaveSphereError('conflict', 'A collection cannot be moved into itself or into one of its own sub-collections.', 'cycle', 409); }),
    });
    await store.loadFacets();
    const answer = await store.moveCollection('a', 'b');
    expect(answer).toContain('cannot be moved into itself');
    expect(port.updateCollection).toHaveBeenCalledWith('a', { parentId: 'b' });
    expect(port.collectionTree).toHaveBeenCalledTimes(1);
    expect(store.busyIds().size).toBe(0);
  });

  it('renames, moves to the top level and reorders among siblings with the full order', async () => {
    const { port, store } = setup({ collectionTree: vi.fn(async () => ({ collections: TREE })) });
    await store.loadFacets();
    await store.renameCollection('d', ' Done ');
    expect(port.updateCollection).toHaveBeenLastCalledWith('d', { name: 'Done' });
    await store.moveCollection('b', null);
    expect(port.updateCollection).toHaveBeenLastCalledWith('b', { parentId: null });
    await store.reorderCollection('c', 'up');
    expect(port.reorderCollections).toHaveBeenLastCalledWith({ parentId: 'a', orderedIds: ['c', 'b'] });
    await store.reorderCollection('a', 'down');
    expect(port.reorderCollections).toHaveBeenLastCalledWith({ parentId: null, orderedIds: ['d', 'a'] });
    vi.mocked(port.reorderCollections).mockClear();
    expect(await store.reorderCollection('a', 'up')).toBeNull(); // already first: nothing to ask
    expect(port.reorderCollections).not.toHaveBeenCalled();
  });

  it('drops a collection filter that the trash took away, and keeps one that is still there', async () => {
    let live = TREE;
    const { store } = setup({ collectionTree: vi.fn(async () => ({ collections: live })) });
    await store.loadFacets();
    store.selectCollection('b');
    expect(store.filters().collectionId).toBe('b');
    live = [TREE[1]!];
    await store.trashCollection('a');
    expect(store.filters().collectionId).toBeNull();
    expect(store.notice()?.text).toContain('Restore it from Trashed collections');
    live = TREE;
    store.selectCollection('d');
    live = [TREE[0]!, treeNode('d')];
    await store.trashCollection('b');
    expect(store.filters().collectionId).toBe('d');
  });

  it('toggles descendants in the filter, which reloads the list with the option', async () => {
    const { port, store } = setup();
    store.selectCollection('a');
    await vi.waitFor(() => expect(port.listItems).toHaveBeenCalled());
    store.setIncludeDescendants(false);
    await vi.waitFor(() => expect(port.listItems).toHaveBeenCalledTimes(2));
    expect(vi.mocked(port.listItems).mock.calls[1]![0]).toMatchObject({ collectionId: 'a', includeDescendants: false });
  });

  it('lists trashed collections from the includeTrashed route (roots only) and restores one', async () => {
    const all = [collection('live'), collection('gone', { trashedAt: '2026-12-01T00:00:00.000Z' }), collection('goneChild', { parentId: 'gone', trashedAt: '2026-12-01T00:00:00.000Z' })];
    const { port, store } = setup({ listCollections: vi.fn(async () => ({ collections: all })) });
    await store.loadTrashedCollections();
    expect(port.listCollections).toHaveBeenCalledWith({ includeTrashed: true });
    expect(store.trashedCollections().data.map((c) => c.id)).toEqual(['gone']);
    expect(await store.restoreCollection('gone')).toBeNull();
    expect(port.restoreCollection).toHaveBeenCalledWith('gone');
    expect(port.listCollections).toHaveBeenCalledTimes(2);
  });

  it('reports a failed trashed-collections load as an error section', async () => {
    const { store } = setup({ listCollections: vi.fn(async () => { throw new SaveSphereError('unreachable', 'down'); }) });
    await store.loadTrashedCollections();
    expect(store.trashedCollections()).toMatchObject({ status: 'error', data: [] });
  });
});

describe('SaveSphereStore tags (Milestone 872)', () => {
  const TAGS = [tag('1', 'old', 3), tag('2', 'new', 5), tag('3', 'other', 1)];

  it('renames after checking the name, reloads the counts and follows an active filter', async () => {
    const { port, store } = setup({ listTags: vi.fn(async () => ({ tags: TAGS })) });
    await store.loadFacets();
    store.selectTag('old');
    expect(await store.renameTag(TAGS[0]!, '  #Older ')).toBeNull();
    expect(port.renameTag).toHaveBeenCalledWith('1', 'older');
    expect(store.filters().tag).toBe('older');
    expect(store.notice()?.text).toBe('Renamed #old to #older.');
  });

  it('does not call the Hub for a taken, unchanged or unusable name', async () => {
    const { port, store } = setup({ listTags: vi.fn(async () => ({ tags: TAGS })) });
    await store.loadFacets();
    expect(await store.renameTag(TAGS[0]!, 'New')).toContain('Merge them instead');
    expect(await store.renameTag(TAGS[0]!, 'old')).toContain('already its name');
    expect(await store.renameTag(TAGS[0]!, 'a,b')).toContain('no commas');
    expect(port.renameTag).not.toHaveBeenCalled();
  });

  it('merges, reports the moved count the Hub returned, and moves a filter on the source to the target', async () => {
    const { port, store } = setup({ listTags: vi.fn(async () => ({ tags: TAGS })), mergeTags: vi.fn(async () => ({ moved: 2, tag: TAGS[1]! })) });
    await store.loadFacets();
    store.selectTag('old');
    expect(await store.mergeTags(TAGS[0]!, TAGS[1]!)).toBeNull();
    expect(port.mergeTags).toHaveBeenCalledWith('1', '2');
    expect(store.notice()?.text).toBe('Merged #old into #new: 2 items moved.');
    expect(store.filters().tag).toBe('new');
    expect(await store.mergeTags(TAGS[0]!, TAGS[0]!)).toContain('different tag');
  });

  it('turns a tag-exists refusal into its fixed sentence', async () => {
    const { store } = setup({
      listTags: vi.fn(async () => ({ tags: TAGS })),
      renameTag: vi.fn(async () => { throw new SaveSphereError('conflict', 'A tag with that name already exists. Merge the two tags to combine them.', 'tag-exists', 409); }),
    });
    await store.loadFacets();
    expect(await store.renameTag(TAGS[2]!, 'fresh')).toContain('Merge the two tags');
  });
});

describe('SaveSphereStore links and the item picker (Milestone 872)', () => {
  it('finds recent items for an empty query and searches titles otherwise, leaving the open item out', async () => {
    const hit = (id: string, title: string) => ({ item: item(id, { title }), score: -1, titleRanges: [] as never[], snippet: null });
    const { port, store } = setup({
      listItems: vi.fn(async () => ({ items: [item('me', { title: 'Me' }), item('r1', { title: 'Recent' }), item('r2', { title: '' })], nextCursor: null })),
      search: vi.fn(async () => ({ results: [hit('s1', 'Roadmap'), hit('me', 'Roadmap me')], nextOffset: null })),
    });
    expect(await store.findItems('  ', 'me')).toEqual([{ id: 'r1', title: 'Recent' }, { id: 'r2', title: 'Untitled' }]);
    expect(port.listItems).toHaveBeenCalledWith({ limit: 9, sort: 'updated', direction: 'desc' });
    expect(await store.findItems(' road ', 'me')).toEqual([{ id: 's1', title: 'Roadmap' }]);
    expect(port.search).toHaveBeenCalledWith('road', { limit: 9 });
  });

  it('lets a failed search reject so the picker can say it could not search', async () => {
    const { store } = setup({ search: vi.fn(async () => { throw new SaveSphereError('unreachable', 'down'); }) });
    await expect(store.findItems('x')).rejects.toMatchObject({ kind: 'unreachable' });
  });

  it('authors a link from the open item, shows it at once with the target title and an optional label', async () => {
    const { port, store } = setup();
    await store.openItem('a');
    expect(await store.addLink({ id: 'b', title: 'Beta' }, 'source', ' read this ')).toBeNull();
    expect(port.createLink).toHaveBeenCalledWith({ fromItemId: 'a', toItemId: 'b', kind: 'source', label: 'read this' });
    expect(store.links().data.map((l) => [l.id, l.kind, l.label])).toEqual([['new-link', 'source', 'read this']]);
    expect(store.linkTitles().get('b')).toBe('Beta');
    await store.addLink({ id: 'c', title: 'C' }, 'related', '');
    expect(port.createLink).toHaveBeenLastCalledWith({ fromItemId: 'a', toItemId: 'c', kind: 'related' });
  });

  it('refuses a self link and a too-long label without asking the Hub', async () => {
    const { port, store } = setup();
    await store.openItem('a');
    expect(await store.addLink({ id: 'a', title: 'Me' }, 'related', '')).toContain('cannot link to itself');
    expect(await store.addLink({ id: 'b', title: 'B' }, 'related', 'x'.repeat(201))).toContain('200 characters');
    expect(port.createLink).not.toHaveBeenCalled();
  });

  it('refuses a link edit on a trashed item', async () => {
    const trashed = setup({ getItem: vi.fn(async (id: string) => item(id, { trashedAt: '2026-12-02T10:00:00.000Z' })) });
    await trashed.store.openItem('a');
    expect(await trashed.store.addLink({ id: 'b', title: 'B' }, 'related', '')).toContain('Restore this item');
  });

  it('relabels and removes only owner-made links, and leaves system and derived ones alone', async () => {
    const manual = link('m1', { label: 'old' });
    const wiki = link('w1', { kind: 'wikilink', source: 'wikilink' });
    const { port, store } = setup({ listLinks: vi.fn(async () => ({ links: [manual, wiki] })) });
    await store.openItem('a');
    await vi.waitFor(() => expect(store.links().status).toBe('loaded'));
    expect(await store.relabelLink(manual, 'new')).toBeNull();
    expect(port.updateLinkLabel).toHaveBeenCalledWith('m1', 'new');
    expect(store.links().data.find((l) => l.id === 'm1')?.label).toBe('new');
    expect(await store.relabelLink(manual, '')).toBeNull();
    expect(port.updateLinkLabel).toHaveBeenLastCalledWith('m1', null);
    expect(await store.relabelLink(wiki, 'x')).toContain('by hand');
    expect(await store.removeLink(wiki)).toContain('by hand');
    expect(port.deleteLink).not.toHaveBeenCalled();
    expect(await store.removeLink(manual)).toBeNull();
    expect(port.deleteLink).toHaveBeenCalledWith('m1');
    expect(store.links().data.map((l) => l.id)).toEqual(['w1']);
  });

  it('creates a note with a title for the wikilink picker', async () => {
    const { port, store } = setup({ createItem: vi.fn(async (body: { title?: string }) => item('n1', { title: body.title ?? '' })) });
    const created = await store.createNote('Fresh idea');
    expect(port.createItem).toHaveBeenCalledWith({ type: 'note', title: 'Fresh idea' });
    expect(created?.title).toBe('Fresh idea');
  });
});
