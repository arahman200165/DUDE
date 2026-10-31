import { BLOCK_ID_MAX_LENGTH } from './limits.js';

const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const BLOCK_ID_RE = /^[A-Za-z0-9_-]+$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

export type RandomBytes = (length: number) => Uint8Array;
export type Clock = () => number;

function format(bytes: Uint8Array): string {
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function build(timestamp: number, counter: number | null, rand: Uint8Array): string {
  const bytes = new Uint8Array(16);
  let t = timestamp;
  for (let i = 5; i >= 0; i--) { bytes[i] = t % 256; t = Math.floor(t / 256); }
  // rand_a is the 12-bit counter when one is supplied, else random.
  const randA = counter ?? (((rand[0] & 0x0f) << 8) | rand[1]);
  bytes[6] = 0x70 | (randA >> 8);
  bytes[7] = randA & 0xff;
  bytes[8] = 0x80 | (rand[2] & 0x3f);
  for (let i = 9; i < 16; i++) bytes[i] = rand[i - 6];
  return format(bytes);
}

function readRandom(randomBytes: RandomBytes): Uint8Array {
  const rand = randomBytes(10);
  if (rand.length < 10) throw new Error('uuidv7: randomBytes returned too few bytes');
  return rand;
}

/** One RFC 9562 UUIDv7. The clock and the random source are injected, so the package touches no host global. */
export function uuidv7(now: Clock, randomBytes: RandomBytes): string {
  return build(Math.floor(now()), null, readRandom(randomBytes));
}

/**
 * A UUIDv7 source whose IDs are strictly increasing within one generator, even when the clock repeats or steps back
 * (the 12-bit counter field orders IDs inside a millisecond; on overflow the timestamp advances by 1 ms). State is held
 * per generator, never at module level.
 */
export function createUuidv7Generator(now: Clock, randomBytes: RandomBytes): () => string {
  let lastTimestamp = -1;
  let lastCounter = 0;
  return () => {
    const rand = readRandom(randomBytes);
    let ts = Math.floor(now());
    let counter: number;
    if (ts > lastTimestamp) {
      counter = ((rand[0] & 0x0f) << 8) | rand[1];
      // Headroom, so a burst inside one millisecond does not overflow at once.
      if (counter > 0x7ff) counter -= 0x800;
    } else {
      ts = lastTimestamp;
      counter = lastCounter + 1;
      if (counter > 0xfff) { ts += 1; counter = 0; }
    }
    lastTimestamp = ts;
    lastCounter = counter;
    return build(ts, counter, rand);
  };
}

export function isUuidV7(value: unknown): value is string {
  return typeof value === 'string' && UUID_V7_RE.test(value);
}

/** The creation time (epoch milliseconds) a UUIDv7 carries, or null when the value is not a UUIDv7. */
export function uuidv7Timestamp(id: string): number | null {
  if (!isUuidV7(id)) return null;
  return parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
}

/** Items, collections and links are identified by UUIDv7. */
export const isItemId = isUuidV7;
export const isCollectionId = isUuidV7;
export const isLinkId = isUuidV7;

/** A block ID as `savesphere-doc` mints and derives them: short, URL-safe and free of the wikilink delimiters. */
export function isBlockId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= BLOCK_ID_MAX_LENGTH && BLOCK_ID_RE.test(value);
}

/** Lowercase hex SHA-256 (the blob identity used by attachments and originals). */
export function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_RE.test(value);
}
