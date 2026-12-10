import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHubClient, uploadFileResumable } from '@dude-devtools/api-client';
import { HUB_PROTOCOL_VERSION, HUB_SYNC_MIN_PROTOCOL } from '@dude-devtools/contracts/hub';
import type { MobileHubTarget } from './types';

/**
 * 32-SS3, Milestone 902 (PD-186 "Binary transport"): the portable `uploadFileResumable` runs UNCHANGED over the Android bridge. Bytes never cross it: a chunk is an empty marker
 * `Uint8Array` that `androidHubTransport` turns into one native `putFileRange(path, [offset, length])`, and the chunk hash is computed natively.
 */
const token = `ddt_${'A'.repeat(43)}`;
const target: MobileHubTarget = { hubUrl: 'https://hub.example:47600', pins: ['A'.repeat(43)] };
const SIZE = 20 * 1024 * 1024 + 123;
const CHUNK = 8 * 1024 * 1024;
const FILE = '/data/user/0/app/files/savesphere-capture/k/files/000-a.bin';

async function bridge() {
  const calls: { fn: string; args: unknown[] }[] = [];
  const json = (body: unknown) => ({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const session = { uploadId: 'up1', state: 'open', size: SIZE, sha256: null, chunkSize: CHUNK, chunkCount: 3, received: [], receivedChunks: 0, receivedBytes: 0, createdAt: 'x', expiresAt: 'y', mime: null, name: null, blob: null, failure: null };
  vi.doMock('expo-modules-core', () => ({ requireNativeModule: () => ({
    request: async (...args: unknown[]) => {
      calls.push({ fn: 'request', args });
      const requestPath = args[3] as string;
      if (requestPath.endsWith('/complete')) return json({ uploadId: 'up1', state: 'complete', sha256: 'a'.repeat(64), size: SIZE, blobRef: 'upload:up1', expiresAt: 'y' });
      return { ...json(session), status: 201 };
    },
    sha256Range: async (...args: unknown[]) => { calls.push({ fn: 'sha256Range', args }); return 'b'.repeat(64); },
    putFileRange: async (...args: unknown[]) => {
      calls.push({ fn: 'putFileRange', args });
      const range = args[5] as [number, number];
      return json({ uploadId: 'up1', index: Math.floor(range[0] / CHUNK), size: range[1], sha256: 'b'.repeat(64), duplicate: false, receivedChunks: 1, receivedBytes: range[1], expiresAt: 'y' });
    },
  }) }));
  const native = await import('./native');
  return { calls, native };
}

afterEach(() => { vi.doUnmock('expo-modules-core'); vi.resetModules(); });

describe('file-range bodies over the Android bridge', () => {
  it('uploads a file with the unchanged portable client, sending paths and ranges, never bytes', async () => {
    const { calls, native } = await bridge();
    const client = createHubClient(native.androidHubTransport(target), { clientProtocol: HUB_PROTOCOL_VERSION, minHubProtocol: HUB_SYNC_MIN_PROTOCOL });
    const blob = await uploadFileResumable(client, native.fileRangeSource(FILE, SIZE), { auth: token, sha256Hex: native.fileRangeSha256, sleep: async () => undefined });
    expect(blob.blobRef).toBe('upload:up1');
    const puts = calls.filter(call => call.fn === 'putFileRange');
    expect(puts.map(call => [call.args[2], call.args[5]])).toEqual([
      ['/api/v1/uploads/up1/chunks/0', [0, CHUNK]], ['/api/v1/uploads/up1/chunks/1', [CHUNK, CHUNK]], ['/api/v1/uploads/up1/chunks/2', [2 * CHUNK, SIZE - 2 * CHUNK]],
    ]);
    for (const put of puts) { expect(put.args[3]).toBe(token); expect(put.args[4]).toBe(FILE); expect(put.args[6]).toBe('b'.repeat(64)); expect(put.args[7]).toBeNull(); }
    expect(calls.filter(call => call.fn === 'sha256Range')).toHaveLength(3);
    // No call carries bytes: every argument is a string, number, null or a [number, number] range.
    for (const call of calls) expect(JSON.stringify(call.args)).not.toMatch(/\{"0":|Uint8Array/);
  });

  it('accepts a file:// URI from expo-file-system and sends the plain path', async () => {
    const { calls, native } = await bridge();
    const client = createHubClient(native.androidHubTransport(target), { clientProtocol: HUB_PROTOCOL_VERSION, minHubProtocol: HUB_SYNC_MIN_PROTOCOL });
    await uploadFileResumable(client, native.fileRangeSource(`file://${FILE.replace('000-a.bin', '000-a%20b.bin')}`, SIZE), { auth: token, sha256Hex: native.fileRangeSha256, sleep: async () => undefined });
    expect(calls.find(call => call.fn === 'putFileRange')?.args[4]).toBe(FILE.replace('000-a.bin', '000-a b.bin'));
  });

  it('still refuses a real byte array, a non-PUT, a missing or non-device bearer and a marker with a JSON body', async () => {
    const { calls, native } = await bridge();
    const transport = native.androidHubTransport(target);
    const failure = /could not be completed/;
    const marker = await native.fileRangeSource(FILE, 10).read(0, 10);
    await expect(transport.request({ method: 'PUT', path: '/api/v1/uploads/up1/chunks/0', rawBody: new Uint8Array([1, 2, 3]), headers: { authorization: `Bearer ${token}` } })).rejects.toThrow(failure);
    await expect(transport.request({ method: 'POST', path: '/api/v1/uploads/up1/chunks/0', rawBody: marker, headers: { authorization: `Bearer ${token}` } })).rejects.toThrow(failure);
    await expect(transport.request({ method: 'PUT', path: '/api/v1/uploads/up1/chunks/0', rawBody: marker, headers: { authorization: 'Bearer not-a-device-token' } })).rejects.toThrow(failure);
    await expect(transport.request({ method: 'PUT', path: '/api/v1/uploads/up1/chunks/0', rawBody: marker, headers: { authorization: `Bearer dit_${'A'.repeat(43)}` } })).rejects.toThrow(failure);
    await expect(transport.request({ method: 'PUT', path: '/api/v1/uploads/up1/chunks/0', rawBody: marker })).rejects.toThrow(failure);
    await expect(transport.request({ method: 'PUT', path: '/api/v1/uploads/up1/chunks/0', rawBody: marker, body: { x: 1 }, headers: { authorization: `Bearer ${token}` } })).rejects.toThrow(failure);
    await expect(native.fileRangeSha256(new Uint8Array(4))).rejects.toThrow(/file ranges/);
    // Not one of the refused calls reached the native module.
    expect(calls).toEqual([]);
  });

  it('rejects a path that cannot be a private file and a range outside the file, before any native call', async () => {
    const { calls, native } = await bridge();
    for (const bad of ['', 'relative/file.bin', 'file:///data/user/0/app/files/savesphere-capture/../databases/dude-devtools.db', '/data/user/0/app/files/savesphere-capture/k/../../databases/dude-devtools.db', '/a/b\0c', `/${'x'.repeat(5000)}`, 'file://%E0%A4%A']) {
      expect(() => native.fileRangeSource(bad, 10), bad.slice(0, 30)).toThrow();
    }
    expect(() => native.fileRangeSource(FILE, -1)).toThrow();
    expect(() => native.fileRangeSource(FILE, 1.5)).toThrow();
    const source = native.fileRangeSource(FILE, 100);
    for (const [offset, length] of [[-1, 10], [0, 0], [95, 10], [0, 1.5], [0, 33 * 1024 * 1024]]) await expect(source.read(offset as number, length as number)).rejects.toThrow('Invalid file range.');
    await expect(native.sha256OfSmallFile(FILE, 33 * 1024 * 1024)).resolves.toBeNull();
    expect(calls).toEqual([]);
  });

  it('hashes a small whole file natively', async () => {
    const { calls, native } = await bridge();
    await expect(native.sha256OfSmallFile(FILE, 1234)).resolves.toBe('b'.repeat(64));
    expect(calls).toEqual([{ fn: 'sha256Range', args: [FILE, 0, 1234] }]);
  });
});

describe('the native transport sources keep secrets and bytes out of logs and bridge types', () => {
  const dir = path.resolve(__dirname, '../../modules/dude-devtools-hub/android/src/main/java/expo/modules/dudedevtoolshub');
  const read = (name: string) => readFileSync(path.join(dir, name), 'utf8');

  it('never logs in the transport, the file guard or the target writer', () => {
    for (const name of ['PinnedHubTransport.kt', 'PrivateFiles.kt', 'UploaderTarget.kt']) expect(read(name), name).not.toMatch(/\bLog\.|println\(|printStackTrace|Timber/);
  });

  it('declares putFileRange with a path, a range and a bearer, and no byte-array parameter', () => {
    const module = read('DudeDevToolsHubModule.kt');
    const declaration = /AsyncFunction\("putFileRange"\)\s*\{([^\n]*)->/.exec(module)?.[1] ?? '';
    expect(declaration).toContain('filePath: String');
    expect(declaration).toContain('range: List<Double>');
    expect(declaration).not.toMatch(/ByteArray|ByteString|Bytes/);
    expect(module).toContain('resolvePrivateFile(filePath, privateFileRoots(context))');
  });
});
