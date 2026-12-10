import { describe, expect, it } from 'vitest';
import { Value } from 'typebox/value';
import { SAVESPHERE_DOC_ID_MAX_LENGTH, SAVESPHERE_DOC_KINDS, SAVESPHERE_ITEM_TYPES, SaveSphereDocAddressQuery, SaveSphereDocClientControl, SaveSphereDocId, SaveSphereDocPullQuery } from '@dude-devtools/contracts/hub';
import { DOC_ID_MAX_LENGTH, DOC_KINDS, ITEM_TYPES, canvasDocId, isDocId, noteBodyDocId, pdfAnnotationsDocId } from '@dude-devtools/savesphere';

const SHA = '0123456789abcdef'.repeat(4);

describe('document kinds: the contracts and the portable package agree (PD-218)', () => {
  it('share the closed kinds, the ID ceiling and the item types', () => {
    expect([...SAVESPHERE_DOC_KINDS]).toEqual([...DOC_KINDS]);
    expect(SAVESPHERE_DOC_ID_MAX_LENGTH).toBe(DOC_ID_MAX_LENGTH);
    expect([...SAVESPHERE_ITEM_TYPES]).toEqual([...ITEM_TYPES]);
    expect(ITEM_TYPES).toContain('canvas');
  });

  it('accept exactly the doc_id forms the helpers build, and refuse what they refuse', () => {
    const good = [noteBodyDocId('item-1'), canvasDocId('item_2'), pdfAnnotationsDocId('att-3', SHA)];
    for (const id of good) {
      expect(Value.Check(SaveSphereDocId, id), id).toBe(true);
      expect(isDocId(id)).toBe(true);
    }
    for (const bad of ['', 'note-body:', 'note-body:a:b', `note-body:a:${SHA}`, 'pdf-annotations:a', 'pdf-annotations:a:short', 'canvas:a b', 'other:a', `note-body:${'x'.repeat(65)}`]) {
      expect(Value.Check(SaveSphereDocId, bad), bad).toBe(false);
      expect(isDocId(bad)).toBe(false);
    }
  });

  it('carry the optional doc_id on the routes and the socket', () => {
    const docId = canvasDocId('c1');
    expect(Value.Check(SaveSphereDocAddressQuery, { docId })).toBe(true);
    expect(Value.Check(SaveSphereDocAddressQuery, {})).toBe(true);
    expect(Value.Check(SaveSphereDocAddressQuery, { docId: 'nope' })).toBe(false);
    expect(Value.Check(SaveSphereDocPullQuery, { docId, afterSeq: '3', limit: '10' })).toBe(true);
    expect(Value.Check(SaveSphereDocClientControl, { type: 'open', channel: 1, item: 'c1', doc: docId })).toBe(true);
    expect(Value.Check(SaveSphereDocClientControl, { type: 'open', channel: 1, item: 'c1' })).toBe(true);
    expect(Value.Check(SaveSphereDocClientControl, { type: 'open', channel: 1, item: 'c1', doc: 'nope' })).toBe(false);
  });
});
