import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { MobileHubEnrollment, MobileHubPersistence } from '../../hub/types';
import { UPLOADER_TARGET_FIELDS, createUploaderTargetWriter, serializeUploaderTarget, uploaderTargetOf, withUploaderTarget, type UploaderTargetPort } from './target-file';

const PIN_A = 'A'.repeat(43);
const PIN_B = 'B'.repeat(43);
const enrollment = (over: Partial<MobileHubEnrollment> = {}): MobileHubEnrollment => ({
  hubUrl: 'https://192.168.1.20:47600', pins: [PIN_A], deviceId: '0198a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b', environmentId: '0198a1b2-c3d4-7e5f-8a6b-aaaaaaaaaaaa', hubInstanceId: '0198a1b2-c3d4-7e5f-8a6b-111111111111',
  authorityEpoch: 3, keyRef: `${'k'.repeat(43)}.0198a1b2-c3d4-7e5f-8a6b-222222222222`, publicKey: 'P'.repeat(43), keyId: 'key-1', registeredAt: '2026-12-08T10:00:00.000Z', spkiActive: PIN_A, spkiNext: PIN_B, proxySpkis: [PIN_B], ...over,
});

function fakePort() {
  const calls: string[] = [];
  const state = { fail: false };
  const port: UploaderTargetPort = {
    async write(json) { if (state.fail) throw new Error('disk'); calls.push(`write:${json}`); },
    async clear() { if (state.fail) throw new Error('disk'); calls.push('clear'); },
  };
  return { port, calls, state };
}

describe('the target file content', () => {
  it('carries the Hub URL, the pins, the trust mode, the ids, the epoch and the key reference, and nothing else', () => {
    const target = uploaderTargetOf(enrollment());
    expect(target).toEqual({
      version: 1, hubUrl: 'https://192.168.1.20:47600', trustMode: 'pinned', pins: [PIN_A], publicCaDomain: null, deviceId: '0198a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b',
      hubInstanceId: '0198a1b2-c3d4-7e5f-8a6b-111111111111', authorityEpoch: 3, keyRef: `${'k'.repeat(43)}.0198a1b2-c3d4-7e5f-8a6b-222222222222`,
    });
    expect(Object.keys(JSON.parse(serializeUploaderTarget(target)) as object)).toEqual([...UPLOADER_TARGET_FIELDS]);
  });

  it('holds no secret: the enrollment public key, the spare pins, the key id and every token-like field stay out', () => {
    const text = serializeUploaderTarget(uploaderTargetOf(enrollment()));
    for (const forbidden of ['P'.repeat(43), PIN_B, 'key-1', 'publicKey', 'registeredAt', 'environmentId', 'ddt_', 'dit_', 'dvt_', 'token', 'signature', 'seed', 'secret', 'password', 'nonce', 'code']) expect(text).not.toContain(forbidden);
    expect(UPLOADER_TARGET_FIELDS).toEqual(['version', 'hubUrl', 'trustMode', 'pins', 'publicCaDomain', 'deviceId', 'hubInstanceId', 'authorityEpoch', 'keyRef']);
  });

  it('a public-CA Hub names its one domain and keeps no pins, even from a stale record', () => {
    const target = uploaderTargetOf(enrollment({ hubUrl: 'https://hub.example.com', trustMode: 'public-ca', trustDomain: 'hub.example.com', pins: [PIN_A] }));
    expect(target).toMatchObject({ trustMode: 'public-ca', publicCaDomain: 'hub.example.com', pins: [] });
  });

  it('refuses a public-CA record the trust rules refuse (another host, no domain), so it can never be written', () => {
    expect(() => uploaderTargetOf(enrollment({ hubUrl: 'https://other.example.com', trustMode: 'public-ca', trustDomain: 'hub.example.com', pins: [] }))).toThrow();
    expect(() => uploaderTargetOf(enrollment({ hubUrl: 'https://hub.example.com', trustMode: 'public-ca', trustDomain: null, pins: [] }))).toThrow();
  });
});

describe('the writer', () => {
  it('writes after enrollment, skips an unchanged target, rewrites on pin drift or an authority change, and clears on disconnect', async () => {
    const { port, calls } = fakePort();
    const writer = createUploaderTargetWriter(port);
    await writer.sync(enrollment());
    await writer.sync(enrollment());
    expect(calls).toHaveLength(1);
    await writer.sync(enrollment({ pins: [PIN_B] }));
    expect(calls).toHaveLength(2);
    expect(JSON.parse(calls[1]!.slice('write:'.length))).toMatchObject({ pins: [PIN_B] });
    await writer.sync(enrollment({ pins: [PIN_B], authorityEpoch: 4 }));
    expect(calls).toHaveLength(3);
    // Fields the worker does not read never cause a rewrite.
    await writer.sync(enrollment({ pins: [PIN_B], authorityEpoch: 4, spkiNext: 'N'.repeat(43), registeredAt: '2027-01-01T00:00:00.000Z' }));
    expect(calls).toHaveLength(3);
    await writer.sync(null);
    await writer.sync(null);
    expect(calls.slice(3)).toEqual(['clear']);
    await writer.sync(enrollment());
    expect(calls).toHaveLength(5);
  });

  it('rewrites a change of trust mode or domain and a re-pairing to another Hub', async () => {
    const { port, calls } = fakePort();
    const writer = createUploaderTargetWriter(port);
    await writer.sync(enrollment());
    await writer.sync(enrollment({ hubUrl: 'https://hub.example.com', trustMode: 'public-ca', trustDomain: 'hub.example.com', pins: [] }));
    await writer.sync(enrollment({ hubUrl: 'https://hub.example.com', trustMode: 'public-ca', trustDomain: 'hub.example.com', pins: [], hubInstanceId: '0198a1b2-c3d4-7e5f-8a6b-999999999999' }));
    expect(calls).toHaveLength(3);
  });

  it('never throws on a failed write and tries again on the next sync', async () => {
    const { port, calls, state } = fakePort();
    const writer = createUploaderTargetWriter(port);
    state.fail = true;
    await expect(writer.sync(enrollment())).resolves.toBeUndefined();
    expect(calls).toEqual([]);
    state.fail = false;
    await writer.sync(enrollment());
    expect(calls).toHaveLength(1);
  });

  it('removes the file for an enrollment the trust rules refuse, so the worker fails closed', async () => {
    const { port, calls } = fakePort();
    const writer = createUploaderTargetWriter(port);
    await writer.sync(enrollment());
    await writer.sync(enrollment({ hubUrl: 'https://other.example.com', trustMode: 'public-ca', trustDomain: 'hub.example.com', pins: [] }));
    expect(calls.at(-1)).toBe('clear');
  });

  it('keeps writes in order when several syncs are in flight', async () => {
    const order: string[] = [];
    let slow = true;
    const writer = createUploaderTargetWriter({
      async write(json) { if (slow) { slow = false; await new Promise((resolve) => setTimeout(resolve, 10)); } order.push(JSON.parse(json).pins[0]); },
      async clear() { order.push('clear'); },
    });
    await Promise.all([writer.sync(enrollment({ pins: [PIN_A] })), writer.sync(enrollment({ pins: [PIN_B] })), writer.sync(null)]);
    expect(order).toEqual([PIN_A, PIN_B, 'clear']);
  });
});

describe('the persistence decorator', () => {
  function inner(failing = false) {
    const log: string[] = [];
    const persistence: MobileHubPersistence = {
      readEnrollment: async () => null, readPendingAttempt: async () => null, savePendingAttempt: async () => { log.push('savePending'); }, clearPendingAttempt: async () => { log.push('clearPending'); },
      commitEnrollment: async () => { if (failing) throw new Error('db'); log.push('commit'); }, saveEnrollment: async () => { if (failing) throw new Error('db'); log.push('save'); },
    };
    return { persistence, log };
  }

  it('writes the target after a commit and after every save (the trust refresh and the authority change), once the store has the enrollment', async () => {
    const { persistence, log } = inner();
    const { port, calls } = fakePort();
    const wrapped = withUploaderTarget(persistence, createUploaderTargetWriter(port));
    await wrapped.commitEnrollment(enrollment());
    await wrapped.saveEnrollment(enrollment({ pins: [PIN_B] }));
    await wrapped.savePendingAttempt({} as never);
    await wrapped.clearPendingAttempt();
    expect(log).toEqual(['commit', 'save', 'savePending', 'clearPending']);
    expect(calls).toHaveLength(2);
  });

  it('does not write for an enrollment the store refused, and shows the store error', async () => {
    const { persistence } = inner(true);
    const { port, calls } = fakePort();
    const wrapped = withUploaderTarget(persistence, createUploaderTargetWriter(port));
    await expect(wrapped.commitEnrollment(enrollment())).rejects.toThrow('db');
    await expect(wrapped.saveEnrollment(enrollment())).rejects.toThrow('db');
    expect(calls).toEqual([]);
  });
});

describe('where the target comes from', () => {
  const root = path.resolve(__dirname, '../..');
  const read = (relative: string): string => readFileSync(path.join(root, relative), 'utf8');

  it('boot wires one writer to the native set and clear calls, and the backend syncs it on every change', () => {
    const boot = read('state/boot.ts');
    expect(boot).toContain('createUploaderTargetWriter({');
    // A write asks the upload job to look (waiting captures can flow); a clear cancels the job (Milestone 903).
    expect(boot).toMatch(/write: async \(json\) => \{ await setCaptureUploadTarget\(json\);[^}]*scheduleCaptureUpload/);
    expect(boot).toMatch(/clear: async \(\) => \{ await clearCaptureUploadTarget\(\);[^}]*cancelCaptureUpload/);
    const backend = read('state/durable-backend.ts');
    expect(backend).toContain('withUploaderTarget(options.store, options.uploaderTarget)');
    expect(backend).toContain('this.options.uploaderTarget?.sync(enrollment)');
  });

  it('the file module imports no storage, secret or logging code', () => {
    const text = read('savesphere/capture/target-file.ts');
    expect(text).not.toMatch(/SecureStore|expo-secure|console\.|AsyncStorage|expo-sqlite/);
  });
});
