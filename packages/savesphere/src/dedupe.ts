import { CAPTURE_CHANNELS, isCaptureChannel } from './capture.js';
import type { CaptureChannel } from './capture.js';
import { CAPTURE_KEY_MAX_LENGTH, CAPTURE_KEY_MIN_LENGTH } from './limits.js';
import type { Sha256Hex } from './export/manifest.js';
import { isSha256Hex } from './ids.js';
import { normalizeUrl } from './url.js';

/**
 * Capture idempotency and dedupe keys (32-SS3, Milestone 894, PD-184, PD-185). Pure: the SHA-256 is injected (`Sha256Hex` of the export manifest: bytes in, lowercase hex out), so the package touches no
 * host crypto.
 *
 * Two different things, kept apart:
 * - the IDEMPOTENCY key identifies one capture ATTEMPT. A retry sends the same key and gets the first answer. A client makes a UUIDv7; a server-side channel derives it with
 *   `deriveCaptureKey` (the SHA-256 of `channel:sourceId`).
 * - the DEDUPE key identifies the THING captured: the SHA-256 of a file's bytes, or the normalized URL of a bookmark. A different idempotency key with the same dedupe key
 *   creates no new item (PD-185).
 */
const KEY_RE = /^[A-Za-z0-9_-]+$/;

/** Whether `value` is an acceptable idempotency key: 8 to 128 characters of letters, digits, `_` and `-` (a UUID and a SHA-256 hex both fit). */
export function isCaptureKey(value: unknown): value is string {
  return typeof value === 'string' && value.length >= CAPTURE_KEY_MIN_LENGTH && value.length <= CAPTURE_KEY_MAX_LENGTH && KEY_RE.test(value);
}

/**
 * The idempotency key of a server-side capture: SHA-256 hex of the UTF-8 text `channel:sourceId` (a Gmail message id, a Message-ID, a watched folder's device, path and content
 * hash). Throws for an unknown channel or an empty source id, so a bug never makes every capture of a channel share one key.
 */
export function deriveCaptureKey(channel: CaptureChannel, sourceId: string, sha256: Sha256Hex): string {
  if (!isCaptureChannel(channel)) throw new Error(`Unknown capture channel "${String(channel)}" (expected one of ${CAPTURE_CHANNELS.join(', ')}).`);
  if (typeof sourceId !== 'string' || sourceId.length === 0) throw new Error('A derived capture key needs a non-empty source id.');
  return sha256(new TextEncoder().encode(`${channel}:${sourceId}`));
}

/** What a capture is deduplicated on: the bytes of a single file, or the normalized URL of a bookmark. */
export type CaptureDedupeKey = { kind: 'sha256'; key: string } | { kind: 'url'; key: string };

/** The dedupe key of a file: its SHA-256 (lowercase hex), or `null` for anything that is not one. */
export function fileDedupeKey(sha256: string): CaptureDedupeKey | null {
  return isSha256Hex(sha256) ? { kind: 'sha256', key: sha256 } : null;
}

/** The dedupe key of a bookmark: its normalized URL (`normalizeUrl`), or `null` when the URL is not an http(s) URL. */
export function urlDedupeKey(url: string): CaptureDedupeKey | null {
  const key = normalizeUrl(url);
  return key === null ? null : { kind: 'url', key };
}
