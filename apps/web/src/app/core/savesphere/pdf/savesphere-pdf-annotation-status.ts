import type { SaveStatus } from '@dude-devtools/savesphere/save-state';
import type { SaveSphereDocConnection } from '../doc-session';

/**
 * The words and tone of the annotation sync chip on the PDF reader (32-SS4, Milestone 978, PD-164). Pure: fixed sentences chosen from the document session's connection and its PD-164 save status, so nothing the Hub
 * said ever reaches a live region. Annotations write only while the link is live, so every other state says they are read-only.
 */
export type AnnotationChipTone = 'ok' | 'busy' | 'warn' | 'bad';

export interface AnnotationSyncChip {
  readonly text: string;
  readonly tone: AnnotationChipTone;
}

export function annotationSyncChip(input: { connection: SaveSphereDocConnection; save: SaveStatus }): AnnotationSyncChip {
  switch (input.connection) {
    case 'connecting':
    case 'syncing':
      return { text: 'Connecting to the Hub…', tone: 'busy' };
    case 'reconnecting':
      return { text: 'Reconnecting: annotations are read-only', tone: 'warn' };
    case 'offline':
      return { text: 'Offline: annotations are read-only', tone: 'bad' };
    case 'unavailable':
      return { text: 'Annotations are not available here', tone: 'bad' };
    case 'refused':
      return { text: 'The Hub refused this annotation layer', tone: 'bad' };
    case 'live':
      if (input.save.state === 'failed') return { text: 'Annotations not saved', tone: 'bad' };
      if (input.save.state === 'saved-to-hub') return { text: 'Annotations saved to Hub', tone: 'ok' };
      return { text: 'Saving annotations…', tone: 'busy' };
  }
}

/** The quiet notice about where annotations live (PD-226). Shown beside the sync chip. */
export const ANNOTATIONS_UNAVAILABLE_ON_HOST = 'Annotations need the Hub web app. This copy shows the PDF only.';
export const ANNOTATIONS_NEED_SECURE_CONTEXT = 'Annotations need a secure (https) connection to your Hub, so this PDF is shown without them.';
export const ANNOTATIONS_LAYER_FAILED = 'The annotation layer could not be opened, so this PDF is shown without annotations.';
