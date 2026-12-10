import { describe, expect, it } from 'vitest';
import { Value } from 'typebox/value';
import { SAVESPHERE_METADATA_OP_TYPES, SaveSphereMetadataOp, SaveSphereMetadataOpEnvelope } from '@dude-devtools/contracts/hub';
import type { MetadataOp, MetadataOpEnvelope } from './metadata-ops.js';

/** The wire schema of the replica's metadata operations (Milestone 867) mirrors the Hub's `MetadataOp` (Milestone 865): same members, same fields. */
const wire = (op: SaveSphereMetadataOp): MetadataOp => op;
const envelope = (value: SaveSphereMetadataOpEnvelope): MetadataOpEnvelope => value;

const ID = '0199abcd-ef01-7123-8abc-0123456789ab';
const SAMPLES: MetadataOp[] = [
  { type: 'item.create', id: ID, itemType: 'note', title: 'T', tags: ['a'], collectionIds: [ID] },
  { type: 'item.update', id: ID, basedOnRevision: 2, patch: { title: 'x', tags: ['a'] }, base: { type: 'note', title: 'T', pinned: false, archived: false, needsReview: false, trashedAt: null, collectionIds: [], tags: [] } },
  { type: 'item.trash', id: ID },
  { type: 'item.restore', id: ID },
  { type: 'collection.create', id: ID, name: 'N', parentId: null },
  { type: 'collection.rename', id: ID, name: 'M' },
  { type: 'collection.move', id: ID, parentId: ID },
  { type: 'collection.trash', id: ID },
  { type: 'collection.restore', id: ID },
  { type: 'member.add', itemId: ID, collectionId: ID },
  { type: 'member.remove', itemId: ID, collectionId: ID },
  { type: 'tag.add', itemId: ID, name: 'a' },
  { type: 'tag.remove', itemId: ID, name: 'a' },
  { type: 'link.create', fromItemId: ID, toItemId: ID, kind: 'related', label: null },
  { type: 'link.remove', id: ID },
];

describe('SaveSphereMetadataOp', () => {
  it('covers exactly the operation types of the Hub applier', () => {
    const members = (SaveSphereMetadataOp as unknown as { anyOf: Array<{ properties: { type: { const: string } } }> }).anyOf.map((m) => m.properties.type.const);
    expect(members).toEqual([...SAVESPHERE_METADATA_OP_TYPES]);
    expect(SAMPLES.map((op) => op.type)).toEqual([...SAVESPHERE_METADATA_OP_TYPES]);
  });

  it('accepts a sample of each Hub operation inside its envelope, and refuses an unknown or extra field', () => {
    for (const op of SAMPLES) {
      const wrapped: MetadataOpEnvelope = { opId: 'op-1', at: '2026-10-31T00:00:00.000Z', op };
      expect(Value.Check(SaveSphereMetadataOpEnvelope, wrapped), op.type).toBe(true);
      expect(wire(op as SaveSphereMetadataOp).type).toBe(op.type);
      expect(envelope(wrapped as SaveSphereMetadataOpEnvelope).op.type).toBe(op.type);
      expect(Value.Check(SaveSphereMetadataOp, { ...op, extra: 1 }), `${op.type} extra`).toBe(false);
    }
    expect(Value.Check(SaveSphereMetadataOp, { type: 'item.purge', id: ID })).toBe(false);
    expect(Value.Check(SaveSphereMetadataOpEnvelope, { opId: '', at: 'x', op: SAMPLES[0] })).toBe(false);
    expect(Value.Check(SaveSphereMetadataOp, { type: 'link.create', fromItemId: ID, toItemId: ID, kind: 'conflict-of' })).toBe(false);
  });
});
