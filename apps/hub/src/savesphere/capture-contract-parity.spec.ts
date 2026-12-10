import { describe, expect, it } from 'vitest';
import { BOOKMARK_ARCHIVE_STATES, BOOKMARK_FETCH_STATES, CAPTURE_CHANNELS, CAPTURE_EVENT_KINDS, CAPTURE_FILES_MAX, CAPTURE_RECEIPT_OUTCOMES, CAPTURE_TEXT_MAX_BYTES, INBOX_REASONS, ITEM_TYPES, isCaptureVersionKey } from '@dude-devtools/savesphere';
import {
  SAVESPHERE_BOOKMARK_ARCHIVE_STATES, SAVESPHERE_BOOKMARK_FETCH_STATES, SAVESPHERE_CAPTURE_CHANNELS, SAVESPHERE_CAPTURE_EVENT_KINDS, SAVESPHERE_CAPTURE_FILES_MAX, SAVESPHERE_CAPTURE_OUTCOMES,
  SAVESPHERE_CAPTURE_TEXT_MAX_LENGTH, SAVESPHERE_CAPTURE_VERSION_KEY_PATTERN, SAVESPHERE_INBOX_REASONS, SAVESPHERE_ITEM_TYPES,
} from '@dude-devtools/contracts/hub';

/** `@dude-devtools/contracts` does not depend on `@dude-devtools/savesphere`, so the closed capture vocabularies are mirrored; this fails when they drift (Milestone 893, PD-156, PD-182 to PD-185). */
describe('capture vocabulary parity between @dude-devtools/savesphere and @dude-devtools/contracts', () => {
  it('mirrors the item types, channels, inbox reasons, outcomes, event kinds and bookmark states', () => {
    expect([...SAVESPHERE_ITEM_TYPES]).toEqual([...ITEM_TYPES]);
    expect([...SAVESPHERE_CAPTURE_CHANNELS]).toEqual([...CAPTURE_CHANNELS]);
    expect([...SAVESPHERE_INBOX_REASONS]).toEqual([...INBOX_REASONS]);
    expect([...SAVESPHERE_CAPTURE_OUTCOMES]).toEqual([...CAPTURE_RECEIPT_OUTCOMES]);
    expect([...SAVESPHERE_CAPTURE_EVENT_KINDS]).toEqual([...CAPTURE_EVENT_KINDS]);
    expect([...SAVESPHERE_BOOKMARK_FETCH_STATES]).toEqual([...BOOKMARK_FETCH_STATES]);
    expect([...SAVESPHERE_BOOKMARK_ARCHIVE_STATES]).toEqual([...BOOKMARK_ARCHIVE_STATES]);
    expect(SAVESPHERE_CAPTURE_FILES_MAX).toBe(CAPTURE_FILES_MAX);
    expect(SAVESPHERE_CAPTURE_TEXT_MAX_LENGTH).toBe(CAPTURE_TEXT_MAX_BYTES);
  });

  it('accepts the same version keys on the wire and in the service', () => {
    const wire = new RegExp(SAVESPHERE_CAPTURE_VERSION_KEY_PATTERN);
    for (const value of ['a'.repeat(64), '0'.repeat(64), 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), `${'a'.repeat(63)}g`, '']) {
      expect(wire.test(value)).toBe(isCaptureVersionKey(value));
    }
  });
});
