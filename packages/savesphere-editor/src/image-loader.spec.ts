import { describe, expect, it } from 'vitest';
import { BRIDGE_IMAGE_CHUNK_BYTES, bytesToBase64, type ToEditorMessage } from './bridge.js';
import { createImageLoader, ImageLoadError, type ImageReply, type ImageRequestMessage } from './image-loader.js';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);

const ascii = (text: string): number[] => [...text].map(c => c.charCodeAt(0));
const be32 = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
/** A PNG header of the given size followed by filler: enough for the header check, which never decodes. */
function png(width: number, height: number, total: number): Uint8Array {
  const out = new Uint8Array(total);
  out.set([0x89, ...ascii('PNG'), 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, ...ascii('IHDR'), ...be32(width), ...be32(height), 8, 6, 0, 0, 0]);
  return out;
}

function chunks(sha256: string, requestId: string, bytes: Uint8Array, mime: 'image/png' = 'image/png'): ImageReply[] {
  const count = Math.max(1, Math.ceil(bytes.byteLength / BRIDGE_IMAGE_CHUNK_BYTES));
  return Array.from({ length: count }, (_, index) => ({
    type: 'image-data' as const, requestId, sha256, mime, index, count, totalBytes: bytes.byteLength,
    dataBase64: bytesToBase64(bytes.subarray(index * BRIDGE_IMAGE_CHUNK_BYTES, (index + 1) * BRIDGE_IMAGE_CHUNK_BYTES)),
  }));
}

interface Rig {
  requests: ImageRequestMessage[];
  urls: Map<string, Blob>;
  revoked: string[];
  timers: Array<{ at: number; run: () => void; cleared: boolean }>;
  loader: ReturnType<typeof createImageLoader>;
  fire: (ms: number) => void;
}

function rig(options: { maxConcurrent?: number; retryDelaysMs?: number[]; timeoutMs?: number } = {}): Rig {
  const requests: ImageRequestMessage[] = [];
  const urls = new Map<string, Blob>();
  const revoked: string[] = [];
  const timers: Rig['timers'] = [];
  let clock = 0;
  const loader = createImageLoader({
    request: message => requests.push(message),
    createObjectURL: blob => {
      const url = `blob:test/${urls.size + 1}`;
      urls.set(url, blob);
      return url;
    },
    revokeObjectURL: url => revoked.push(url),
    timers: { set: (run, ms) => { const t = { at: clock + ms, run, cleared: false }; timers.push(t); return t; }, clear: handle => { (handle as { cleared: boolean }).cleared = true; } },
    ...options,
  });
  return {
    requests, urls, revoked, timers, loader,
    fire: ms => {
      clock += ms;
      for (const t of [...timers]) if (!t.cleared && t.at <= clock) { t.cleared = true; t.run(); }
    },
  };
}

describe('createImageLoader', () => {
  it('asks once per hash, builds a blob URL typed from the bytes and serves every node of that picture', async () => {
    const r = rig();
    const first = r.loader.resolve(SHA_A);
    const second = r.loader.resolve(SHA_A);
    expect(second).toBe(first);
    expect(r.requests).toEqual([{ type: 'image-request', requestId: 'img-1', sha256: SHA_A }]);
    for (const part of chunks(SHA_A, 'img-1', png(40, 30, BRIDGE_IMAGE_CHUNK_BYTES * 2 + 5))) r.loader.receive(part);
    const url = await first;
    expect(url).toBe('blob:test/1');
    expect(r.urls.get(url)!.type).toBe('image/png');
    expect(r.urls.get(url)!.size).toBe(BRIDGE_IMAGE_CHUNK_BYTES * 2 + 5);
    // A later node for the same picture needs no new request.
    expect(await r.loader.resolve(SHA_A)).toBe(url);
    expect(r.requests).toHaveLength(1);
  });

  it('runs two requests at a time and starts the next as one finishes', async () => {
    const r = rig();
    const a = r.loader.resolve(SHA_A);
    const b = r.loader.resolve(SHA_B);
    const c = r.loader.resolve(SHA_C);
    expect(r.requests.map(m => m.sha256)).toEqual([SHA_A, SHA_B]);
    for (const part of chunks(SHA_A, 'img-1', png(2, 2, 40))) r.loader.receive(part);
    await a;
    expect(r.requests.map(m => m.sha256)).toEqual([SHA_A, SHA_B, SHA_C]);
    for (const part of chunks(SHA_B, 'img-2', png(2, 2, 40))) r.loader.receive(part);
    for (const part of chunks(SHA_C, 'img-3', png(2, 2, 40))) r.loader.receive(part);
    await Promise.all([b, c]);
  });

  it('rejects on an image-error and forgets the hash so a later node asks again', async () => {
    const r = rig();
    const first = r.loader.resolve(SHA_A);
    r.loader.receive({ type: 'image-error', requestId: 'img-1', reason: 'too-large' });
    await expect(first).rejects.toMatchObject({ reason: 'too-large' });
    const again = r.loader.resolve(SHA_A);
    expect(r.requests).toHaveLength(2);
    expect(again).not.toBe(first);
  });

  it('asks again after a not-cached answer on the retry schedule, then gives up', async () => {
    const r = rig({ retryDelaysMs: [100, 200] });
    const p = r.loader.resolve(SHA_A);
    r.loader.receive({ type: 'image-error', requestId: 'img-1', reason: 'not-cached' });
    expect(r.requests).toHaveLength(1);
    r.fire(100);
    expect(r.requests).toHaveLength(2);
    r.loader.receive({ type: 'image-error', requestId: 'img-2', reason: 'not-cached' });
    r.fire(200);
    expect(r.requests).toHaveLength(3);
    r.loader.receive({ type: 'image-error', requestId: 'img-3', reason: 'not-cached' });
    await expect(p).rejects.toMatchObject({ reason: 'not-cached' });
    expect(r.requests).toHaveLength(3);
  });

  it('retries a not-attached answer too: a picture just added from the phone is not in the replica until sync brings it', async () => {
    const r = rig({ retryDelaysMs: [100] });
    const p = r.loader.resolve(SHA_A);
    r.loader.receive({ type: 'image-error', requestId: 'img-1', reason: 'not-attached' });
    r.fire(100);
    expect(r.requests).toHaveLength(2);
    for (const part of chunks(SHA_A, 'img-2', png(2, 2, 40))) r.loader.receive(part);
    await expect(p).resolves.toMatch(/^blob:/);
  });

  it('does not retry any other refusal', async () => {
    const r = rig({ retryDelaysMs: [100] });
    const p = r.loader.resolve(SHA_A);
    r.loader.receive({ type: 'image-error', requestId: 'img-1', reason: 'type' });
    await expect(p).rejects.toBeInstanceOf(ImageLoadError);
    r.fire(1000);
    expect(r.requests).toHaveLength(1);
  });

  it('times out a request that native never answers and frees its slot', async () => {
    const r = rig({ timeoutMs: 500, maxConcurrent: 1 });
    const a = r.loader.resolve(SHA_A);
    const b = r.loader.resolve(SHA_B);
    expect(r.requests).toHaveLength(1);
    r.fire(500);
    await expect(a).rejects.toMatchObject({ reason: 'timeout' });
    expect(r.requests.map(m => m.sha256)).toEqual([SHA_A, SHA_B]);
    b.catch(() => undefined);
  });

  it('refuses bytes that are not a raster picture whatever type the frames claim, and svg-looking bytes too', async () => {
    const r = rig();
    const p = r.loader.resolve(SHA_A);
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>');
    for (const part of chunks(SHA_A, 'img-1', svg)) r.loader.receive(part);
    await expect(p).rejects.toMatchObject({ reason: 'type' });
    expect(r.urls.size).toBe(0);
  });

  it('refuses a picture over the PD-236 pixel limits even when native sent it', async () => {
    const r = rig();
    const p = r.loader.resolve(SHA_A);
    for (const part of chunks(SHA_A, 'img-1', png(20_000, 20_000, 64))) r.loader.receive(part);
    await expect(p).rejects.toMatchObject({ reason: 'type' });
  });

  it('drops a broken answer: wrong hash, out-of-order chunks, a changed total, extra bytes', async () => {
    const make = async (mutate: (parts: ImageReply[]) => ImageReply[], total = BRIDGE_IMAGE_CHUNK_BYTES + 3): Promise<unknown> => {
      const r = rig();
      const p = r.loader.resolve(SHA_A);
      for (const part of mutate(chunks(SHA_A, 'img-1', png(2, 2, total)))) r.loader.receive(part);
      return p.then(() => 'ok', (e: ImageLoadError) => e.reason);
    };
    expect(await make(parts => parts.map(m => ({ ...m, sha256: SHA_B }) as ImageReply))).toBe('invalid');
    expect(await make(parts => [parts[1]!, parts[0]!])).toBe('invalid');
    expect(await make(parts => parts.map((m, i) => (i === 1 ? { ...m, totalBytes: 99 } : m) as ImageReply))).toBe('invalid');
    expect(await make(parts => [parts[0]!, parts[0]!])).toBe('invalid');
    expect(await make(parts => parts.map(m => ({ ...m, dataBase64: 'AAAA' }) as ImageReply))).toBe('invalid');
  });

  it('ignores replies for requests it never made, and for finished ones', async () => {
    const r = rig();
    r.loader.receive({ type: 'image-error', requestId: 'img-99', reason: 'type' });
    r.loader.receive(chunks(SHA_A, 'img-1', png(2, 2, 40))[0]!);
    const p = r.loader.resolve(SHA_A);
    for (const part of chunks(SHA_A, 'img-1', png(2, 2, 40))) r.loader.receive(part);
    await p;
    r.loader.receive({ type: 'image-error', requestId: 'img-1', reason: 'type' });
    expect(r.revoked).toEqual([]);
  });

  it('rejects a malformed hash without asking', async () => {
    const r = rig();
    await expect(r.loader.resolve('../etc/passwd')).rejects.toMatchObject({ reason: 'invalid' });
    await expect(r.loader.resolve(SHA_A.toUpperCase())).rejects.toMatchObject({ reason: 'invalid' });
    expect(r.requests).toEqual([]);
  });

  it('revokes every URL and rejects what waits on reset and destroy', async () => {
    const r = rig();
    const done = r.loader.resolve(SHA_A);
    for (const part of chunks(SHA_A, 'img-1', png(2, 2, 40))) r.loader.receive(part);
    const url = await done;
    const waiting = r.loader.resolve(SHA_B);
    r.loader.reset();
    expect(r.revoked).toEqual([url]);
    await expect(waiting).rejects.toMatchObject({ reason: 'closed' });
    // The loader works again after a reset, and asks afresh.
    r.loader.resolve(SHA_A).catch(() => undefined);
    expect(r.requests.filter(m => m.sha256 === SHA_A)).toHaveLength(2);
    r.loader.destroy();
    await expect(r.loader.resolve(SHA_A)).rejects.toMatchObject({ reason: 'closed' });
  });

  it('never posts anything but a request message', () => {
    const r = rig();
    r.loader.resolve(SHA_A).catch(() => undefined);
    const message: ToEditorMessage | ImageRequestMessage = r.requests[0]!;
    expect(Object.keys(message).sort()).toEqual(['requestId', 'sha256', 'type']);
  });
});
