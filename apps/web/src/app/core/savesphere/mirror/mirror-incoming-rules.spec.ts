import { describe, expect, it } from 'vitest';
import { mergeText3 } from '@dude-devtools/sync';
import { composeMirrorFile } from '@dude-devtools/savesphere';
import { notebookForFolders, planIncoming, titleFromFileName } from './mirror-incoming-rules';
import type { IncomingCollection, IncomingContext, IncomingEventInput, IncomingItem } from './mirror-incoming-rules';

const ID = 'item-00000001';
const item = (over: Partial<IncomingItem> = {}): IncomingItem => ({ id: ID, type: 'note', title: 'Meeting', tags: ['work'], collectionIds: ['nb-work'], trashed: false, ...over });
const books: IncomingCollection[] = [
  { id: 'nb-work', name: 'Work', parentId: null, kind: 'notebook', trashed: false },
  { id: 'nb-proj', name: 'Projects', parentId: 'nb-work', kind: 'notebook', trashed: false },
  { id: 'nb-home', name: 'Home', parentId: null, kind: 'notebook', trashed: false },
];
const ctx = (over: Partial<IncomingContext> = {}): IncomingContext => ({ item: item(), docBody: 'Hello world\n', collections: books, attachments: [], mergeText: mergeText3, ...over });
const fm = (extra = ''): string => `savesphere_id: ${ID}\ntype: note\ntitle: "Meeting"\ntags: [work]\nnotebooks: [Work]${extra}`;
const ev = (over: Partial<IncomingEventInput> = {}): IncomingEventInput => ({ kind: 'changed', path: 'Work/Meeting [00000001].md', oldPath: null, itemId: ID, journalState: 'written', fileText: composeMirrorFile(fm(), 'Hello world\n'), baseBody: 'Hello world\n', ...over });
const file = (body: string, front = fm()): string => composeMirrorFile(front, body);

describe('planIncoming: a changed file', () => {
  it('applies a file-only edit as a forward edit that trusts the block ids of our own file', () => {
    const plan = planIncoming(ev({ fileText: file('Hello world\n\nAdded paragraph ^abcd1234\n') }), ctx());
    expect(plan).toMatchObject({ kind: 'apply', decision: 'file-only', restore: false, trustBlockIds: true, patch: null, warning: null });
    if (plan.kind === 'apply') { expect(plan.newBody).toContain('Added paragraph'); expect(plan.base).toContain('Added paragraph'); expect(plan.frontMatterRaw).toContain(ID); }
  });

  it('does nothing to the document when only the document moved or nothing differs', () => {
    expect(planIncoming(ev(), ctx({ docBody: 'Hello world\n\nDoc side\n' }))).toMatchObject({ kind: 'apply', decision: 'doc-only', newBody: null });
    expect(planIncoming(ev({ fileText: file('Hello world\r\n') }), ctx())).toMatchObject({ kind: 'apply', decision: 'unchanged', newBody: null });
    expect(planIncoming(ev({ baseBody: 'old\n', fileText: file('Same\n') }), ctx({ docBody: 'Same\n' }))).toMatchObject({ kind: 'apply', decision: 'unchanged', newBody: null });
  });

  it('merges edits to different blocks and to far-apart words of one block', () => {
    const base = 'First paragraph here.\n\nSecond paragraph here.\n';
    const merged = planIncoming(ev({ baseBody: base, fileText: file('First paragraph here, edited in the file.\n\nSecond paragraph here.\n') }), ctx({ docBody: 'First paragraph here.\n\nSecond paragraph here, edited in the app.\n' }));
    expect(merged).toMatchObject({ kind: 'apply', decision: 'merged' });
    if (merged.kind === 'apply') expect(merged.newBody).toBe('First paragraph here, edited in the file.\n\nSecond paragraph here, edited in the app.\n');
    const wordsBase = 'alpha beta gamma delta epsilon zeta eta theta iota kappa\n';
    const far = planIncoming(ev({ baseBody: wordsBase, fileText: file('ALPHA beta gamma delta epsilon zeta eta theta iota kappa\n') }), ctx({ docBody: 'alpha beta gamma delta epsilon zeta eta theta iota KAPPA\n' }));
    expect(far).toMatchObject({ kind: 'apply', decision: 'merged' });
    if (far.kind === 'apply') expect(far.newBody).toBe('ALPHA beta gamma delta epsilon zeta eta theta iota KAPPA\n');
  });

  it('a block changed on both sides is a conflict that applies nothing, metadata included', () => {
    const plan = planIncoming(ev({ baseBody: 'Same block\n', fileText: file('File block\n', fm().replace('title: "Meeting"', 'title: "Renamed"')) }), ctx({ docBody: 'Doc block\n' }));
    expect(plan).toMatchObject({ kind: 'conflict', itemId: ID, blocks: [0] });
  });

  it('with no merge base the file is applied only when it already equals the document', () => {
    expect(planIncoming(ev({ baseBody: null, fileText: file('Hello world\n') }), ctx())).toMatchObject({ kind: 'apply', decision: 'unchanged', notes: ['no-merge-base'] });
    expect(planIncoming(ev({ baseBody: null, fileText: file('Different\n') }), ctx())).toMatchObject({ kind: 'conflict' });
  });

  it('a ` ^id` suffix is trusted only for a file that carries this item\'s savesphere_id', () => {
    expect(planIncoming(ev({ fileText: file('Changed ^abcd1234\n') }), ctx())).toMatchObject({ trustBlockIds: true });
    expect(planIncoming(ev({ fileText: file('Changed ^abcd1234\n', 'title: "x"') }), ctx())).toMatchObject({ trustBlockIds: false });
    expect(planIncoming(ev({ fileText: file('Changed ^abcd1234\n', 'savesphere_id: item-99999999') }), ctx())).toMatchObject({ trustBlockIds: false, notes: ['id-mismatch'], frontMatterRaw: null });
    expect(planIncoming(ev({ fileText: 'Changed ^abcd1234\n' }), ctx())).toMatchObject({ trustBlockIds: false, frontMatterRaw: null });
  });

  it('turns front matter edits into one metadata patch (title, tags, notebooks) and ignores read-only keys', () => {
    const edited = fm().replace('title: "Meeting"', 'title: "New title"').replace('tags: [work]', 'tags: [work, urgent]').replace('notebooks: [Work]', 'notebooks: [Work, Home]');
    const plan = planIncoming(ev({ fileText: file('Hello world\n', `${edited}\ncreated: 1999-01-01`) }), ctx());
    expect(plan).toMatchObject({ kind: 'apply', patch: { title: 'New title', tags: ['work', 'urgent'], collectionIds: ['nb-work', 'nb-home'] } });
    const removal = planIncoming(ev({ fileText: file('Hello world\n', fm().replace('tags: [work]', 'tags: []')) }), ctx());
    expect(removal).toMatchObject({ patch: { tags: [] } });
    const missing = planIncoming(ev({ fileText: file('Hello world\n', 'savesphere_id: ' + ID) }), ctx());
    expect(missing).toMatchObject({ patch: null }); // a missing tags line means unchanged, never "remove all"
    const unknown = planIncoming(ev({ fileText: file('Hello world\n', fm().replace('notebooks: [Work]', 'notebooks: [Nowhere]')) }), ctx());
    expect(unknown).toMatchObject({ patch: null, notes: ['notebook-unresolved'] }); // no removal while a name is unresolved
  });

  it('hostile front matter applies the body only, is not carried forward and is reported', () => {
    for (const hostile of ['title: &anchor x', 'tags: *alias', 'a: !!python/object x', '<<: *d', '\tbad: 1', 'savesphere_id: ' + ID + '\nnot a key line']) {
      const plan = planIncoming(ev({ fileText: file('Hello world\n\nBody edit\n', hostile) }), ctx());
      expect(plan, hostile).toMatchObject({ kind: 'apply', decision: 'file-only', patch: null, frontMatterRaw: null, warning: 'front-matter-refused', trustBlockIds: false });
      if (plan.kind === 'apply') expect(plan.newBody).toContain('Body edit');
    }
  });

  it('maps attachment links in the file back to blob links before comparing', () => {
    const sha = 'a'.repeat(64);
    const body = (link: string): string => `Look: [pic](${link})\n`;
    const plan = planIncoming(
      ev({ baseBody: body(`/api/v1/savesphere/blobs/${sha}`), fileText: file(body('../_attachments/aaaaaaaa-pic.png')) }),
      ctx({ docBody: body(`/api/v1/savesphere/blobs/${sha}`), attachments: [{ sha256: sha, name: 'pic.png' }] }),
    );
    expect(plan).toMatchObject({ kind: 'apply', decision: 'unchanged', base: body(`/api/v1/savesphere/blobs/${sha}`) });
  });

  it('refuses an item that is not a note or bookmark, ignores a missing item and an item in the trash, restores after a deleted file came back', () => {
    expect(planIncoming(ev(), ctx({ item: item({ type: 'file' }) }))).toEqual({ kind: 'refuse', reason: 'not-note' });
    expect(planIncoming(ev(), ctx({ item: null }))).toEqual({ kind: 'ignore', reason: 'no-item' });
    expect(planIncoming(ev(), ctx({ item: item({ trashed: true }) }))).toEqual({ kind: 'ignore', reason: 'item-trashed' });
    expect(planIncoming(ev({ journalState: 'gone' }), ctx({ item: item({ trashed: true }) }))).toMatchObject({ kind: 'apply', restore: true });
    expect(planIncoming(ev({ journalState: 'recycled' }), ctx({ item: item({ trashed: true }) }))).toMatchObject({ restore: true });
  });

  it('a rename is planned like a change at the new path', () => {
    expect(planIncoming(ev({ kind: 'renamed', path: 'Home/Moved.md', oldPath: 'Work/Meeting [00000001].md' }), ctx())).toMatchObject({ kind: 'apply', itemId: ID, decision: 'unchanged' });
  });
});

describe('planIncoming: a new file', () => {
  const newEv = (path: string, text: string): IncomingEventInput => ({ kind: 'new', path, oldPath: null, itemId: null, journalState: null, fileText: text, baseBody: null });

  it('creates a note in the notebook its folders name, titled from the front matter, a heading or the file name', () => {
    expect(planIncoming(newEv('Work/Projects/Plan.md', '# Big plan\n\ntext\n'), ctx({ item: null }))).toMatchObject({ kind: 'create', title: 'Big plan', collectionIds: ['nb-proj'], trustBlockIds: false, frontMatterRaw: null, warning: null });
    expect(planIncoming(newEv('Home/Groceries [abcd1234].md', 'milk\n'), ctx({ item: null }))).toMatchObject({ title: 'Groceries', collectionIds: ['nb-home'] });
    expect(planIncoming(newEv('Loose.md', file('x\n', 'title: "Given"\ntags: [a, b]\nnotebooks: [Home]')), ctx({ item: null }))).toMatchObject({ title: 'Given', tags: ['a', 'b'], collectionIds: ['nb-home'] });
  });

  it('an unknown or ambiguous folder leaves the note unfiled; ids are literal text without our front matter', () => {
    const plan = planIncoming(newEv('Mystery/Deep/x.md', 'body ^abcd1234\n'), ctx({ item: null }));
    expect(plan).toMatchObject({ kind: 'create', collectionIds: [], trustBlockIds: false, notes: ['folder-unresolved'] });
    const twice = [...books, { id: 'nb-work2', name: 'work', parentId: null, kind: 'notebook', trashed: false }];
    expect(notebookForFolders('Work/a.md', twice)).toEqual({ id: null, unresolved: true });
    expect(notebookForFolders('a.md', books)).toEqual({ id: null, unresolved: false });
    expect(notebookForFolders('Work/Projects/a.md', books)).toEqual({ id: 'nb-proj', unresolved: false });
  });

  it('a copy of one of our files keeps its block ids; hostile front matter creates the body only', () => {
    expect(planIncoming(newEv('Copy.md', file('a ^abcd1234\n')), ctx({ item: null }))).toMatchObject({ trustBlockIds: true });
    expect(planIncoming(newEv('Bad.md', file('text\n', 'title: &a x')), ctx({ item: null }))).toMatchObject({ kind: 'create', warning: 'front-matter-refused', body: 'text\n', title: 'Bad' });
  });
});

describe('planIncoming: a deleted file', () => {
  const gone: IncomingEventInput = { kind: 'gone', path: 'a.md', oldPath: null, itemId: ID, journalState: 'written', fileText: null, baseBody: null };
  it('trashes the item (recoverable), idempotently, and never a non-note', () => {
    expect(planIncoming(gone, ctx())).toEqual({ kind: 'trash', itemId: ID, alreadyTrashed: false });
    expect(planIncoming(gone, ctx({ item: item({ trashed: true }) }))).toEqual({ kind: 'trash', itemId: ID, alreadyTrashed: true });
    expect(planIncoming(gone, ctx({ item: null }))).toEqual({ kind: 'ignore', reason: 'no-item' });
    expect(planIncoming(gone, ctx({ item: item({ type: 'password' }) }))).toEqual({ kind: 'refuse', reason: 'not-note' });
  });
});

describe('titleFromFileName', () => {
  it('drops the extension and the id suffix', () => {
    expect(titleFromFileName('A/B/My note [a1b2c3d4].md')).toBe('My note');
    expect(titleFromFileName('Plain.MD')).toBe('Plain');
    expect(titleFromFileName('.md')).toBe('Untitled');
  });
});
