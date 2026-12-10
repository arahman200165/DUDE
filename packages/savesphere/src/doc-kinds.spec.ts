import { describe, expect, it } from 'vitest';
import { DOC_ID_MAX_LENGTH, canvasDocId, docKindOfId, isDocId, isDocKind, noteBodyDocId, pdfAnnotationsDocId } from './doc-kinds.js';

const SHA = 'ab'.repeat(32);

describe('document kinds and doc_id (PD-218)', () => {
  it('derives the three forms deterministically', () => {
    expect(noteBodyDocId('item-1')).toBe('note-body:item-1');
    expect(canvasDocId('item-1')).toBe('canvas:item-1');
    expect(pdfAnnotationsDocId('att_1', SHA)).toBe(`pdf-annotations:att_1:${SHA}`);
  });

  it('names the kind of a well-formed id and refuses everything else', () => {
    expect(docKindOfId(noteBodyDocId('a'))).toBe('note-body');
    expect(docKindOfId(canvasDocId('a'))).toBe('canvas');
    expect(docKindOfId(pdfAnnotationsDocId('a', SHA))).toBe('pdf-annotations');
    for (const bad of ['', 'a', 'note-body:', 'note-body:a:b', 'canvas:a b', `note-body:a:${SHA}`, 'pdf-annotations:a', 'pdf-annotations:a:short', 'other:a', `note-body:${'x'.repeat(65)}`]) {
      expect(docKindOfId(bad), bad).toBeNull();
      expect(isDocId(bad)).toBe(false);
    }
  });

  it('fits the longest form in the ceiling and knows the closed kinds', () => {
    expect(pdfAnnotationsDocId('a'.repeat(64), SHA).length).toBeLessThanOrEqual(DOC_ID_MAX_LENGTH);
    expect(isDocKind('canvas')).toBe(true);
    expect(isDocKind('ink')).toBe(false);
  });
});
