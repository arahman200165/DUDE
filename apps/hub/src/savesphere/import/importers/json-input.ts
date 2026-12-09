import { ArchiveRefusedError } from '../import-archive.js';
import type { ArchiveEntry } from '../import-archive.js';

/**
 * Safe reading of JSON from an import archive (32-SS3, Milestone 916: the Instagram and TikTok importers). The text is read under a byte cap, parsed once, and everything after that goes through the
 * type guards below: a social export is hostile input, so a wrong type, a missing field or an absurd array is an ordinary "not there", never an exception. The parsers using these helpers never
 * recurse over the document without a depth bound.
 */
export type Json = unknown;
export type JsonRecord = Record<string, unknown>;

export const isRecord = (value: unknown): value is JsonRecord => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The text of a field when it is a string, clipped to `max` characters, else null. */
export const textOf = (value: unknown, max = 100_000): string | null => (typeof value === 'string' ? (value.length > max ? value.slice(0, max) : value) : null);

export type JsonRead = { ok: true; value: Json } | { ok: false; reason: 'too-large' | 'unreadable' };

/** Reads a whole entry as JSON: `too-large` over `maxBytes`, `unreadable` when it is not JSON. Never throws for the content (an archive failure other than a size refusal propagates). */
export async function readJsonEntry(entry: ArchiveEntry, maxBytes: number): Promise<JsonRead> {
  let text: string;
  try {
    text = await entry.text(maxBytes);
  } catch (error) {
    if (error instanceof ArchiveRefusedError && error.reason === 'entry-too-large') return { ok: false, reason: 'too-large' };
    throw error;
  }
  try {
    return { ok: true, value: JSON.parse(text) as Json };
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
}

/**
 * Instagram writes every string as UTF-8 bytes read as Latin-1 (`Ã¢` for the euro sign's lead bytes and so on). The repair re-reads the characters as bytes and decodes them as UTF-8; text that is not
 * that shape (a character above U+00FF, or bytes that are not valid UTF-8, which is what real Latin-1 text looks like) is returned unchanged, so the repair never damages text that was fine.
 */
export function fixMojibake(text: string): string {
  let high = false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code > 0xff) return text;
    if (code >= 0x80) high = true;
  }
  if (!high) return text;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(text, 'latin1'));
  } catch {
    return text;
  }
}

/** A Unix time in seconds (a number or a numeric string; milliseconds are recognised) as epoch seconds between 2005 and 2100, else null. */
export function epochSecondsOf(value: unknown): number | null {
  let n: number;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string' && /^\d{1,16}$/.test(value)) n = Number(value);
  else return null;
  if (!Number.isFinite(n)) return null;
  if (n > 1e11) n /= 1000;
  return n >= 1.1e9 && n <= 4.1e9 ? Math.floor(n) : null;
}

export const isoOfSeconds = (seconds: number): string => new Date(seconds * 1000).toISOString();
