import { describe, expect, it } from 'vitest';
import { AGENT_METHODS, isAgentMethod, parseAgentEvent } from './agent-protocol.js';
import {
  SAVESPHERE_AGENT_METHODS, SAVESPHERE_CHANGE_ITEMS_MAX, SAVESPHERE_METHODS, SAVESPHERE_UPDATE_MAX_BYTES, isSaveSphereAgentMethod, saveSphereBase64Size,
} from './savesphere-agent.js';
import type { SaveSphereAgentMethod } from './savesphere-agent.js';

const parse = (method: SaveSphereAgentMethod, value: unknown) => (SAVESPHERE_METHODS[method].parse as (v: unknown) => { ok: boolean; params?: unknown })(value);
const b64 = (n: number): string => Buffer.alloc(n, 1).toString('base64');
const ok = (method: SaveSphereAgentMethod, value: unknown): unknown => {
  const result = parse(method, value);
  expect(result.ok, `${method} ${JSON.stringify(value)}`).toBe(true);
  return result.params;
};
const refused = (method: SaveSphereAgentMethod, value: unknown): void => { expect(parse(method, value).ok, `${method} ${JSON.stringify(value)}`).toBe(false); };

describe('the SaveSphere method table', () => {
  it('names every method once, in the Agent allowlist, with a unique dude:savesphere channel', () => {
    const channels = SAVESPHERE_AGENT_METHODS.map((m) => SAVESPHERE_METHODS[m].channel);
    expect(new Set(channels).size).toBe(channels.length);
    for (const m of SAVESPHERE_AGENT_METHODS) {
      expect(m.startsWith('savesphere.')).toBe(true);
      expect(isAgentMethod(m)).toBe(true);
      expect(AGENT_METHODS.filter((x) => x === m)).toHaveLength(1);
      expect(SAVESPHERE_METHODS[m].channel).toMatch(/^dude:savesphere:[A-Za-z:]+$/);
      expect([0, 1]).toContain(SAVESPHERE_METHODS[m].arity);
    }
    expect(isSaveSphereAgentMethod('savesphere.items.list')).toBe(true);
    for (const v of ['savesphere.vault.unlock', 'constructor', '__proto__', 5, null]) expect(isSaveSphereAgentMethod(v)).toBe(false);
  });

  it('refuses every non-object and every object with an unknown key, with the prototype tricks too', () => {
    const polluted = JSON.parse('{"__proto__":{"itemId":"a"}}') as unknown;
    const inherited = Object.create({ itemId: 'a' }) as unknown;
    for (const method of SAVESPHERE_AGENT_METHODS) {
      for (const hostile of [null, undefined, [], ['a'], 'a', 5, true, { zzz: 1 }, polluted, inherited, new Map(), () => 1]) refused(method, hostile);
    }
  });
});

describe('strict parameters', () => {
  it('accepts exactly the documented shapes', () => {
    expect(ok('savesphere.status', {})).toEqual({});
    expect(ok('savesphere.enable', {})).toEqual({});
    expect(ok('savesphere.enable', { budgetBytes: 512 * 1024 ** 2 })).toEqual({ budgetBytes: 512 * 1024 ** 2 });
    expect(ok('savesphere.wipe', { discardPending: true })).toEqual({ discardPending: true });
    expect(ok('savesphere.items.list', {})).toEqual({});
    expect(ok('savesphere.items.list', { filter: { tag: 'a', trashed: 'any', archived: false, sort: 'title', direction: 'asc', limit: 500, offset: 0, collectionId: 'c1', includeDescendants: true } })).toBeTruthy();
    expect(ok('savesphere.items.search', { q: 'hello', options: { limit: 50, offset: 500, dateField: 'created', from: '2026-01-01' } })).toBeTruthy();
    expect(ok('savesphere.items.edit', { itemId: 'n1', patch: { title: 'T', pinned: true, tags: ['a'], collectionIds: ['c-1'] } })).toBeTruthy();
    expect(ok('savesphere.saveStates', { itemIds: ['a', 'b'] })).toEqual({ itemIds: ['a', 'b'] });
    expect(ok('savesphere.ops.list', { states: ['rejected', 'conflict', 'conflict'] })).toEqual({ states: ['rejected', 'conflict'] });
    expect(ok('savesphere.attachments.read', { attachmentId: 'a1', start: 0, length: 8 * 1024 * 1024 })).toBeTruthy();
  });

  it('refuses ids that are not the Hub\'s shape, in every id position', () => {
    for (const id of ['', '../x', 'a/b', 'a b', 'a'.repeat(65), 5, null, {}, ['a'], 'a\u0000b', 'é']) {
      refused('savesphere.items.get', { itemId: id });
      refused('savesphere.items.trash', { itemId: id });
      refused('savesphere.doc.read', { itemId: id });
      refused('savesphere.links.list', { itemId: id });
      refused('savesphere.items.edit', { itemId: id, patch: { title: 'x' } });
      refused('savesphere.attachments.read', { attachmentId: id });
      refused('savesphere.items.list', { filter: { collectionId: id } });
      refused('savesphere.saveStates', { itemIds: [id] });
      refused('savesphere.items.create', { id });
    }
  });

  it('bounds numbers, lists and strings', () => {
    for (const budget of [0, -1, 1.5, NaN, Infinity, '1', 2 ** 53, null]) { refused('savesphere.enable', { budgetBytes: budget }); refused('savesphere.budget.set', { budgetBytes: budget }); }
    refused('savesphere.budget.set', {});
    refused('savesphere.items.list', { filter: { limit: 501 } });
    refused('savesphere.items.list', { filter: { limit: 0 } });
    refused('savesphere.items.list', { filter: { offset: -1 } });
    refused('savesphere.items.list', { filter: { type: 'secure-note' } });
    refused('savesphere.items.list', { filter: { type: 'credential' } });
    refused('savesphere.items.list', { filter: { sort: 'size' } });
    refused('savesphere.items.list', { filter: { trashed: 'yes' } });
    refused('savesphere.items.list', { filter: { unknown: 1 } });
    refused('savesphere.items.list', { filter: [] });
    refused('savesphere.items.search', { q: 'x'.repeat(257) });
    refused('savesphere.items.search', { q: 5 });
    refused('savesphere.items.search', { q: 'x', options: { limit: 51 } });
    refused('savesphere.items.search', { q: 'x', options: { offset: 501 } });
    refused('savesphere.items.search', { q: 'x', options: { pinned: true } });
    refused('savesphere.items.edit', { itemId: 'a', patch: {} });
    refused('savesphere.items.edit', { itemId: 'a', patch: { title: 'x'.repeat(301) } });
    refused('savesphere.items.edit', { itemId: 'a', patch: { tags: Array.from({ length: 51 }, (_, i) => `t${i}`) } });
    refused('savesphere.items.edit', { itemId: 'a', patch: { tags: ['x'.repeat(201)] } });
    refused('savesphere.items.edit', { itemId: 'a', patch: { tags: [''] } });
    refused('savesphere.items.edit', { itemId: 'a', patch: { collectionIds: ['../x'] } });
    refused('savesphere.items.edit', { itemId: 'a', patch: { type: 'note' } });
    refused('savesphere.items.create', { type: 'note' });
    refused('savesphere.items.create', { title: 'x'.repeat(301) });
    refused('savesphere.saveStates', { itemIds: [] });
    refused('savesphere.saveStates', { itemIds: Array.from({ length: 201 }, (_, i) => `i${i}`) });
    refused('savesphere.ops.list', { states: [] });
    refused('savesphere.ops.list', { states: ['done'] });
    refused('savesphere.ops.dismiss', { opId: '' });
    refused('savesphere.ops.dismiss', { opId: 'x'.repeat(129) });
    refused('savesphere.attachments.read', { attachmentId: 'a', start: -1 });
    refused('savesphere.attachments.read', { attachmentId: 'a', length: 8 * 1024 * 1024 + 1 });
    refused('savesphere.wipe', { discardPending: 'yes' });
  });

  it('bounds an update to 256 KiB of well-formed base64 (PD-161)', () => {
    expect(ok('savesphere.doc.append', { itemId: 'a', update: b64(1) })).toBeTruthy();
    expect(ok('savesphere.doc.append', { itemId: 'a', update: b64(SAVESPHERE_UPDATE_MAX_BYTES), opId: 'op-1' })).toBeTruthy();
    refused('savesphere.doc.append', { itemId: 'a', update: b64(SAVESPHERE_UPDATE_MAX_BYTES + 1) });
    for (const update of ['', 'abc', 'abcd=', '====', 'ab!d', 'YQ==YQ==', 5, null, { length: 4 }, 'YQ=']) refused('savesphere.doc.append', { itemId: 'a', update });
    refused('savesphere.doc.append', { itemId: 'a', update: b64(3), opId: '../x' });
    refused('savesphere.doc.append', { itemId: 'a', update: b64(3), extra: 1 });
    expect(saveSphereBase64Size('YQ==')).toBe(1);
    expect(saveSphereBase64Size('YWJj')).toBe(3);
    expect(saveSphereBase64Size('YQ')).toBe(-1);
  });

  it('bounds derived passages and links in count, size and shape', () => {
    const passage = { blockId: 'b1', kind: 'paragraph', text: 'hello' };
    const link = { blockId: 'b1', targetItemId: 'n2' };
    expect(ok('savesphere.doc.setDerived', { itemId: 'a', derived: { passages: [passage], links: [link, { ...link, targetBlockId: 'b2', label: 'L' }] } })).toBeTruthy();
    const derived = (d: unknown) => ({ itemId: 'a', derived: d });
    refused('savesphere.doc.setDerived', derived({ passages: [] }));
    refused('savesphere.doc.setDerived', derived({ passages: [], links: [], extra: 1 }));
    refused('savesphere.doc.setDerived', derived({ passages: Array.from({ length: 10_001 }, () => passage), links: [] }));
    refused('savesphere.doc.setDerived', derived({ passages: [], links: Array.from({ length: 10_001 }, () => link) }));
    refused('savesphere.doc.setDerived', derived({ passages: [{ ...passage, text: 'x'.repeat(64 * 1024 + 1) }], links: [] }));
    refused('savesphere.doc.setDerived', derived({ passages: Array.from({ length: 200 }, () => ({ ...passage, text: 'x'.repeat(64 * 1024) })), links: [] }));
    refused('savesphere.doc.setDerived', derived({ passages: [{ ...passage, blockId: '../x' }], links: [] }));
    refused('savesphere.doc.setDerived', derived({ passages: [{ ...passage, kind: '' }], links: [] }));
    refused('savesphere.doc.setDerived', derived({ passages: [{ ...passage, extra: 1 }], links: [] }));
    refused('savesphere.doc.setDerived', derived({ passages: [], links: [{ ...link, targetItemId: '../x' }] }));
    refused('savesphere.doc.setDerived', derived({ passages: [], links: [{ ...link, label: '' }] }));
    refused('savesphere.doc.append', { itemId: 'a', update: b64(3), derived: { passages: [], links: [{ blockId: 'b' }] } });
  });
});

describe('push events', () => {
  const change = { source: 'sync', items: ['a'], itemsTruncated: false, docs: [], state: false, outbox: true, blobs: false };
  it('parses a well-formed change and a status, and nothing else', () => {
    expect(parseAgentEvent({ type: 'event', event: 'savesphere.changed', change })).toEqual({ type: 'event', event: 'savesphere.changed', change });
    expect(parseAgentEvent({ type: 'event', event: 'savesphere.status', status: { phase: 'idle' } })).toBeTruthy();
    expect(parseAgentEvent({ type: 'event', event: 'savesphere.status', status: 'idle' })).toBeNull();
    for (const bad of [
      { ...change, source: 'elsewhere' }, { ...change, items: 'a' }, { ...change, items: [5] }, { ...change, items: Array.from({ length: SAVESPHERE_CHANGE_ITEMS_MAX + 1 }, () => 'a') },
      { ...change, docs: [null] }, { ...change, state: 1 }, { ...change, itemsTruncated: 'no' }, { ...change, items: ['a'.repeat(65)] }, null, 'x',
    ]) expect(parseAgentEvent({ type: 'event', event: 'savesphere.changed', change: bad })).toBeNull();
  });

  it('keeps only the known fields of a change', () => {
    const parsed = parseAgentEvent({ type: 'event', event: 'savesphere.changed', change: { ...change, title: 'leak' } });
    expect(JSON.stringify(parsed)).not.toContain('leak');
  });
});
