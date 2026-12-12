import { describe, expect, it } from 'vitest';
import type { SaveSphereDocConnection } from '../doc-session';
import { annotationSyncChip } from './savesphere-pdf-annotation-status';

const SAVED = { state: 'saved-to-hub', outstanding: 0 } as const;

describe('annotation sync chip', () => {
  it('says annotations are read-only whenever the link is not live', () => {
    expect(annotationSyncChip({ connection: 'reconnecting', save: SAVED })).toEqual({ text: 'Reconnecting: annotations are read-only', tone: 'warn' });
    expect(annotationSyncChip({ connection: 'offline', save: SAVED }).tone).toBe('bad');
    expect(annotationSyncChip({ connection: 'refused', save: SAVED }).tone).toBe('bad');
    expect(annotationSyncChip({ connection: 'unavailable', save: SAVED }).tone).toBe('bad');
  });

  it('shows connecting while the channel opens', () => {
    for (const connection of ['connecting', 'syncing'] as SaveSphereDocConnection[]) expect(annotationSyncChip({ connection, save: SAVED }).tone).toBe('busy');
  });

  it('follows the PD-164 state once live', () => {
    expect(annotationSyncChip({ connection: 'live', save: SAVED })).toEqual({ text: 'Annotations saved to Hub', tone: 'ok' });
    expect(annotationSyncChip({ connection: 'live', save: { state: 'pending-upload', outstanding: 2 } })).toEqual({ text: 'Saving annotations…', tone: 'busy' });
    expect(annotationSyncChip({ connection: 'live', save: { state: 'failed', outstanding: 1 } })).toEqual({ text: 'Annotations not saved', tone: 'bad' });
  });
});
