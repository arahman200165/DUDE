import { describe, expect, it } from 'vitest';
import { Value } from 'typebox/value';
import {
  HUB_INGEST_CAPTURE_PATH, HUB_SAVESPHERE_CAPTURE_PATH, SAVESPHERE_CAPTURE_BODY_LIMIT, SAVESPHERE_INGEST_CAPTURE_CHANNELS, SAVESPHERE_PUBLIC_CAPTURE_CHANNELS, SAVESPHERE_BOOKMARK_ARCHIVE_STATES, SAVESPHERE_BOOKMARK_FETCH_STATES, SAVESPHERE_CAPTURE_CHANNELS, SAVESPHERE_CAPTURE_EVENT_KINDS,
  SAVESPHERE_CAPTURE_FILES_MAX, SAVESPHERE_CAPTURE_OUTCOMES, SAVESPHERE_CAPTURE_TEXT_MAX_LENGTH, SAVESPHERE_INBOX_REASONS, SaveSphereBookmark, SaveSphereCaptureEnvelope, SaveSphereCaptureEvent,
  SaveSphereCaptureResponse, SaveSphereInboxState,
} from './savesphere-capture.schema.js';

const KEY = '0192f0f4-7b7a-7a3e-8e1a-4c1f9a6f2b11';
const ID = '0192f0f4-7b7a-7a3e-8e1a-4c1f9a6f2b12';
const T = '2026-12-07T00:00:00.000Z';
const SHA = 'a'.repeat(64);
const BOOKMARK = {
  itemId: ID, url: 'https://example.com/a?utm_source=x', normalizedUrl: 'https://example.com/a', finalUrl: null, siteName: 'Example', description: null, iconSha256: SHA, imageSha256: null,
  fetchState: 'done', fetchError: null, fetchedAt: T, archiveState: 'none', archiveError: null,
};

describe('SaveSphere capture contract', () => {
  it('names the paths and the closed vocabularies of PD-183 to PD-185', () => {
    expect(HUB_SAVESPHERE_CAPTURE_PATH).toBe('/api/v1/savesphere/captures');
    expect(HUB_INGEST_CAPTURE_PATH).toBe('/api/v1/ingest/captures');
    expect([...SAVESPHERE_CAPTURE_CHANNELS]).toEqual(['quick', 'share-android', 'share-pwa', 'drop', 'ingest', 'mail-forward', 'gmail', 'graph-mail', 'teams', 'imap', 'watch-folder', 'bookmarklet']);
    expect([...SAVESPHERE_INBOX_REASONS]).toEqual(['capture', 'duplicate', 'needs-review', 'import-report']);
    expect([...SAVESPHERE_CAPTURE_OUTCOMES]).toEqual(['created', 'seen-again']);
    expect([...SAVESPHERE_CAPTURE_EVENT_KINDS]).toEqual(['captured', 'seen-again']);
    expect([...SAVESPHERE_BOOKMARK_FETCH_STATES]).toEqual(['pending', 'done', 'failed', 'blocked', 'skipped']);
    expect([...SAVESPHERE_BOOKMARK_ARCHIVE_STATES]).toEqual(['none', 'pending', 'done', 'failed', 'refused']);
    expect(SAVESPHERE_CAPTURE_TEXT_MAX_LENGTH).toBe(262144);
    expect(SAVESPHERE_CAPTURE_FILES_MAX).toBe(50);
  });

  it('accepts a minimal envelope and a full one', () => {
    expect(Value.Check(SaveSphereCaptureEnvelope, { idempotencyKey: KEY, channel: 'quick', text: 'hello' })).toBe(true);
    expect(Value.Check(SaveSphereCaptureEnvelope, { idempotencyKey: 'a'.repeat(64), channel: 'gmail' })).toBe(true); // a SHA-256 hex key of a server-side channel
    expect(Value.Check(SaveSphereCaptureEnvelope, {
      idempotencyKey: KEY, channel: 'share-android', source: { deviceId: 'dev-1', account: 'me@example.com', url: 'https://example.com/a', sourceId: '<m1@example.com>' }, clientAt: T, title: 'Title',
      text: 'body', url: 'https://example.com/a', files: ['up_1', 'up-2'], remark: 'for later',
    })).toBe(true);
  });

  it('refuses an envelope with a missing or malformed key, an unknown channel or an unknown field', () => {
    expect(Value.Check(SaveSphereCaptureEnvelope, { channel: 'quick' })).toBe(false);
    expect(Value.Check(SaveSphereCaptureEnvelope, { idempotencyKey: KEY })).toBe(false);
    for (const key of ['', 'short', 'k'.repeat(129), 'has space 1234', '../etc/passwd', 'a/b/c/d/e/f']) expect(Value.Check(SaveSphereCaptureEnvelope, { idempotencyKey: key, channel: 'quick' }), key).toBe(false);
    expect(Value.Check(SaveSphereCaptureEnvelope, { idempotencyKey: KEY, channel: 'sms' })).toBe(false);
    expect(Value.Check(SaveSphereCaptureEnvelope, { idempotencyKey: KEY, channel: 'quick', extra: 1 })).toBe(false);
    expect(Value.Check(SaveSphereCaptureEnvelope, { idempotencyKey: KEY, channel: 'quick', source: { deviceId: 'd', extra: 1 } })).toBe(false);
  });

  it('bounds the text at 256 KiB of characters, the title at 300 and the URL, remark, files and source fields', () => {
    const base = { idempotencyKey: KEY, channel: 'quick' } as const;
    expect(Value.Check(SaveSphereCaptureEnvelope, { ...base, text: 'x'.repeat(SAVESPHERE_CAPTURE_TEXT_MAX_LENGTH) })).toBe(true);
    expect(Value.Check(SaveSphereCaptureEnvelope, { ...base, text: 'x'.repeat(SAVESPHERE_CAPTURE_TEXT_MAX_LENGTH + 1) })).toBe(false);
    expect(Value.Check(SaveSphereCaptureEnvelope, { ...base, title: 'x'.repeat(300) })).toBe(true);
    expect(Value.Check(SaveSphereCaptureEnvelope, { ...base, title: 'x'.repeat(301) })).toBe(false);
    expect(Value.Check(SaveSphereCaptureEnvelope, { ...base, url: '' })).toBe(false);
    expect(Value.Check(SaveSphereCaptureEnvelope, { ...base, url: `https://e.com/${'a'.repeat(8192)}` })).toBe(false);
    expect(Value.Check(SaveSphereCaptureEnvelope, { ...base, remark: 'x'.repeat(4001) })).toBe(false);
    expect(Value.Check(SaveSphereCaptureEnvelope, { ...base, source: { sourceId: 'x'.repeat(513) } })).toBe(false);
    expect(Value.Check(SaveSphereCaptureEnvelope, { ...base, files: Array.from({ length: 50 }, (_, i) => `u${i}`) })).toBe(true);
    expect(Value.Check(SaveSphereCaptureEnvelope, { ...base, files: Array.from({ length: 51 }, (_, i) => `u${i}`) })).toBe(false);
    expect(Value.Check(SaveSphereCaptureEnvelope, { ...base, files: ['u1', 'u1'] })).toBe(false); // an upload is consumed once
    for (const bad of [[''], ['../x'], ['a b'], ['a'.repeat(65)]]) expect(Value.Check(SaveSphereCaptureEnvelope, { ...base, files: bad })).toBe(false);
  });

  it('answers with the receipt: item, key, channel, outcome and whether it was a replay', () => {
    const response = { itemId: ID, key: KEY, channel: 'quick', outcome: 'created', duplicate: false };
    expect(Value.Check(SaveSphereCaptureResponse, response)).toBe(true);
    expect(Value.Check(SaveSphereCaptureResponse, { ...response, outcome: 'seen-again', duplicate: true })).toBe(true);
    expect(Value.Check(SaveSphereCaptureResponse, { ...response, outcome: 'duplicate' })).toBe(false); // a replay is not an outcome
    expect(Value.Check(SaveSphereCaptureResponse, { ...response, duplicate: 'yes' })).toBe(false);
    const { itemId: _unused, ...incomplete } = response;
    expect(Value.Check(SaveSphereCaptureResponse, incomplete)).toBe(false);
    expect(Value.Check(SaveSphereCaptureResponse, { ...response, extra: 1 })).toBe(false);
  });

  it('carries the inbox fields with a closed reason', () => {
    expect(Value.Check(SaveSphereInboxState, { inboxAt: null, inboxReason: null, snoozedUntil: null, sourceMeta: null })).toBe(true);
    expect(Value.Check(SaveSphereInboxState, { inboxAt: T, inboxReason: 'duplicate', snoozedUntil: T, sourceMeta: { chat: 'Crew', ids: [1, 2] } })).toBe(true);
    expect(Value.Check(SaveSphereInboxState, { inboxAt: T, inboxReason: 'snoozed', snoozedUntil: null, sourceMeta: null })).toBe(false);
    expect(Value.Check(SaveSphereInboxState, { inboxAt: T, inboxReason: 'capture', snoozedUntil: null, sourceMeta: 'text' })).toBe(false);
    expect(Value.Check(SaveSphereInboxState, { inboxAt: T, inboxReason: 'capture', snoozedUntil: null })).toBe(false);
  });

  it('describes a bookmark and an event strictly', () => {
    expect(Value.Check(SaveSphereBookmark, BOOKMARK)).toBe(true);
    expect(Value.Check(SaveSphereBookmark, { ...BOOKMARK, fetchState: 'fetching' })).toBe(false);
    expect(Value.Check(SaveSphereBookmark, { ...BOOKMARK, archiveState: 'archived' })).toBe(false);
    expect(Value.Check(SaveSphereBookmark, { ...BOOKMARK, iconSha256: 'not-a-hash' })).toBe(false);
    expect(Value.Check(SaveSphereBookmark, { ...BOOKMARK, extra: 1 })).toBe(false);
    const event = { id: ID, itemId: ID, kind: 'seen-again', channel: 'gmail', source: null, deviceId: null, clientAt: null, at: T };
    expect(Value.Check(SaveSphereCaptureEvent, event)).toBe(true);
    expect(Value.Check(SaveSphereCaptureEvent, { ...event, kind: 'merged' })).toBe(false);
    expect(Value.Check(SaveSphereCaptureEvent, { ...event, channel: 'sms' })).toBe(false);
  });

  it('scopes the public routes: a 512 KiB body, no server-side channel for an HTTP caller, and an ingest token captures as `ingest` only', () => {
    expect(SAVESPHERE_CAPTURE_BODY_LIMIT).toBe(512 * 1024);
    expect([...SAVESPHERE_PUBLIC_CAPTURE_CHANNELS]).toEqual(['quick', 'share-android', 'share-pwa', 'drop', 'watch-folder', 'bookmarklet']);
    expect([...SAVESPHERE_INGEST_CAPTURE_CHANNELS]).toEqual(['ingest']);
    for (const channel of [...SAVESPHERE_PUBLIC_CAPTURE_CHANNELS, ...SAVESPHERE_INGEST_CAPTURE_CHANNELS]) expect(SAVESPHERE_CAPTURE_CHANNELS as readonly string[]).toContain(channel);
    for (const server of ['mail-forward', 'gmail', 'graph-mail', 'teams', 'imap']) expect(SAVESPHERE_PUBLIC_CAPTURE_CHANNELS as readonly string[]).not.toContain(server);
  });
});
