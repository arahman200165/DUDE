import { docKindOfId, pdfAnnotationsDocId } from '@dude-devtools/savesphere';

/**
 * The identity of an annotation layer (PD-218, PD-226): one `pdf-annotations` document per (item, attachment, source SHA-256), whose `doc_id` is `pdf-annotations:<attachmentId>:<sha256>`. The item is
 * not part of the ID (an attachment belongs to one item); the SHA-256 is, so a different file is a different, empty layer and annotations never move onto bytes they were not made on. The derivation
 * is `pdfAnnotationsDocId` of `@dude-devtools/savesphere`, the one rule the Hub, the desktop replica and Android share; this wrapper only refuses an input that would not form a valid `doc_id`.
 */
export function annotationLayerDocId(attachmentId: string, sourceSha256: string): string {
  const docId = pdfAnnotationsDocId(attachmentId, sourceSha256);
  if (docKindOfId(docId) !== 'pdf-annotations') throw new RangeError('not a valid attachment id and SHA-256');
  return docId;
}

/** The attachment ID and source SHA-256 a layer `doc_id` names, or undefined when it is not one. */
export function parseAnnotationLayerDocId(docId: string): { attachmentId: string; sourceSha256: string } | undefined {
  if (docKindOfId(docId) !== 'pdf-annotations') return undefined;
  const parts = docId.split(':');
  return { attachmentId: parts[1]!, sourceSha256: parts[2]! };
}
