import { readFileSync } from 'node:fs';
import path from 'node:path';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * The Hub worker's share-target handler (32-SS3, Milestone 900, PD-184, PD-187): `apps/hub/web-static/hub-share-target.js`, a dependency-free classic script the Hub worker imports. It is evaluated here
 * in this realm with a fake worker `self` (like the web app's own interop spec does), against a fake IndexedDB, so the real FormData, File, Request and WebCrypto of Node are the inputs.
 */
const REPO = path.resolve(import.meta.dirname, '..', '..', '..', '..');
const SOURCE = readFileSync(path.join(REPO, 'apps', 'hub', 'web-static', 'hub-share-target.js'), 'utf8');
const ORIGIN = 'https://hub.test';
const KEY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function load(): any {
  const self: any = { location: { origin: ORIGIN }, crypto: globalThis.crypto };
  new Function('self', SOURCE)(self);
  return self.DudeDevToolsHubShareTarget;
}
const share: any = load();

const post = (form: FormData, headers: Record<string, string> = {}): Request => new Request(`${ORIGIN}/savesphere/share-target`, { method: 'POST', body: form, headers });
const formOf = (fields: Record<string, string | File | Array<string | File>>): FormData => {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) for (const one of Array.isArray(value) ? value : [value]) form.append(name, one);
  return form;
};
const file = (name: string, content: string | Uint8Array, type = 'text/plain'): File => new File([content as BlobPart], name, { type, lastModified: 1_700_000_000_000 });

const req = (db: IDBDatabase, store: string): Promise<any[]> =>
  new Promise((resolve, reject) => {
    const r = db.transaction(store).objectStore(store).getAll();
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
const openDb = (factory: IDBFactory): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    const r = factory.open(share.DB_NAME, share.DB_VERSION);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
const decrypt = async (key: CryptoKey, iv: Uint8Array, data: ArrayBuffer, aad: string): Promise<ArrayBuffer> =>
  crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv as BufferSource, additionalData: new TextEncoder().encode(aad) }, key, data);

afterEach(() => vi.restoreAllMocks());

describe('isShareTargetRequest', () => {
  it('matches only a same-origin POST to exactly the share-target path', () => {
    const r = (url: string, method = 'POST') => ({ url, method });
    expect(share.isShareTargetRequest(r(`${ORIGIN}/savesphere/share-target`), ORIGIN)).toBe(true);
    expect(share.isShareTargetRequest(r(`${ORIGIN}/savesphere/share-target?x=1`), ORIGIN)).toBe(true);
    for (const url of [`${ORIGIN}/savesphere/share-target/`, `${ORIGIN}/savesphere/capture`, `${ORIGIN}/api/v1/savesphere/captures`, 'https://other.test/savesphere/share-target', 'nonsense']) {
      expect(share.isShareTargetRequest(r(url), ORIGIN), url).toBe(false);
    }
    expect(share.isShareTargetRequest(r(`${ORIGIN}/savesphere/share-target`, 'GET'), ORIGIN)).toBe(false);
    expect(share.isShareTargetRequest(undefined, ORIGIN)).toBe(false);
  });
});

describe('parseShare', () => {
  const entries = (...pairs: Array<[string, unknown]>) => pairs;

  it('takes a title, a text and a link, cleaned', () => {
    const r = share.parseShare(entries(['title', '  A‮title\u0000  '], ['text', 'line one\r\nline\u0007 two'], ['url', 'https://example.com/a?b=1']));
    expect(r.ok).toBe(true);
    expect(r.share).toMatchObject({ title: 'Atitle', text: 'line one\nline two', url: 'https://example.com/a?b=1', files: [] });
  });

  it('an Android text that is one link is the link; a text that ends in a link keeps what came before it', () => {
    expect(share.parseShare(entries(['text', 'https://example.com/x'])).share).toMatchObject({ text: '', url: 'https://example.com/x' });
    expect(share.parseShare(entries(['text', 'Read this\nhttps://example.com/x'])).share).toMatchObject({ text: 'Read this', url: 'https://example.com/x' });
    expect(share.parseShare(entries(['text', 'see https://example.com/x for more'])).share).toMatchObject({ text: 'see https://example.com/x for more', url: null });
  });

  it('refuses a link that is not plain http or https and takes it as text instead of a link', () => {
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'https://user:pw@example.com/', 'ftp://example.com/', 'not a url']) {
      const r = share.parseShare(entries(['url', bad]));
      expect(r.ok, bad).toBe(false);
      expect(r.code, bad).toBe('empty');
    }
    expect(share.parseShare(entries(['url', 'https://example.com/ok'])).share.url).toBe('https://example.com/ok');
    expect(share.parseShare(entries(['url', `https://example.com/${'a'.repeat(9000)}`, ])).ok).toBe(false);
  });

  it('refuses an empty share, a text field that is a file and a flood of fields', () => {
    expect(share.parseShare([])).toEqual({ ok: false, code: 'empty' });
    expect(share.parseShare(entries(['text', '   \n '], ['title', ' ']))).toEqual({ ok: false, code: 'empty' });
    expect(share.parseShare(entries(['text', file('a.txt', 'x')]))).toEqual({ ok: false, code: 'invalid' });
    expect(share.parseShare(entries(['files', 'not a file']))).toEqual({ ok: false, code: 'invalid' });
    expect(share.parseShare(Array.from({ length: 201 }, () => ['title', 'x'] as [string, unknown]))).toEqual({ ok: false, code: 'invalid' });
  });

  it('ignores unknown fields and zero-byte files', () => {
    const r = share.parseShare(entries(['unknown', 'x'], ['files', file('empty.txt', '')], ['files', file('a.txt', 'abc')], ['text', 'hi']));
    expect(r.share.files).toHaveLength(1);
    expect(share.parseShare(entries(['unknown', 'x'], ['files', file('empty.txt', '')])).code).toBe('empty');
  });

  it('caps text at 256 KiB (refused, never cut), a title at 300 (cut: it is only a label), files at 50, a file and the total at 100 MiB', () => {
    expect(share.parseShare(entries(['text', 'a'.repeat(256 * 1024)])).ok).toBe(true);
    expect(share.parseShare(entries(['text', 'a'.repeat(256 * 1024 + 1)]))).toEqual({ ok: false, code: 'too-large' });
    expect(share.parseShare(entries(['title', 'T'.repeat(500)], ['text', 'x'])).share.title).toHaveLength(300);
    expect(share.parseShare(Array.from({ length: 50 }, (_, i) => ['files', file(`f${i}`, 'x')] as [string, unknown])).ok).toBe(true);
    expect(share.parseShare(Array.from({ length: 51 }, (_, i) => ['files', file(`f${i}`, 'x')] as [string, unknown]))).toEqual({ ok: false, code: 'too-many' });
    const big = (size: number) => ({ name: 'big', size, arrayBuffer: async () => new ArrayBuffer(0) });
    const MIB = 1024 * 1024;
    expect(share.parseShare(entries(['files', big(100 * MIB)])).ok).toBe(true);
    expect(share.parseShare(entries(['files', big(100 * MIB + 1)]))).toEqual({ ok: false, code: 'too-large' });
    expect(share.parseShare(entries(['files', big(60 * MIB)], ['files', big(60 * MIB)]))).toEqual({ ok: false, code: 'too-large' });
  });
});

describe('uuidv7', () => {
  it('is a version 7 UUID that sorts by time', () => {
    const fill = (a: Uint8Array) => { a.fill(0xab); };
    const a = share.uuidv7(1_700_000_000_000, fill);
    const b = share.uuidv7(1_700_000_000_001, fill);
    expect(a).toMatch(KEY_RE);
    expect(a < b).toBe(true);
    expect(a.slice(0, 8) + a.slice(9, 13)).toBe(Math.floor(1_700_000_000_000).toString(16).padStart(12, '0'));
  });
});

describe('storeShare: what is written', () => {
  it('keeps one encrypted record and its encrypted files in the capture database, with no owner and nothing readable', async () => {
    const factory = new IDBFactory();
    const parsed = share.parseShare([['title', 'Secret title'], ['text', 'Secret body text'], ['url', 'https://example.com/secret-path'], ['files', file('Report 2026.pdf', 'PDF-BYTES-1234', 'application/pdf')]]);
    const key: string = await share.storeShare(parsed.share, { indexedDB: factory, now: () => 1_700_000_000_000 });
    expect(key).toMatch(KEY_RE);

    const db = await openDb(factory);
    expect([...db.objectStoreNames].sort()).toEqual(['captures', 'files', 'keys']);
    const [record] = await req(db, 'captures');
    expect(record).toMatchObject({ key, v: 1, channel: 'share-pwa', state: 'locally-saved', owner: null, createdAt: 1_700_000_000_000, attempts: 0, nextAttemptAt: null, failure: null, fileCount: 1, bytes: 14 });
    // Nothing the sender shared is readable in any stored field.
    const raw = JSON.stringify(record, (_k, v) => (v instanceof ArrayBuffer || ArrayBuffer.isView(v) ? Array.from(new Uint8Array(v as ArrayBuffer)) : v));
    for (const secret of ['Secret', 'secret-path', 'Report']) expect(raw).not.toContain(secret);

    const [{ key: aes }] = await req(db, 'keys');
    expect(aes.extractable).toBe(false);
    const payload = JSON.parse(new TextDecoder().decode(await decrypt(aes, record.iv, record.data, `capture:${key}:payload`)));
    expect(payload).toEqual({
      v: 1,
      draft: { idempotencyKey: key, channel: 'share-pwa', clientAt: '2023-11-14T22:13:20.000Z', title: 'Secret title', text: 'Secret body text', url: 'https://example.com/secret-path' },
      files: [{ name: 'Report 2026.pdf', type: 'application/pdf', size: 14, lastModified: 1_700_000_000_000 }],
      uploads: [null],
    });
    const [stored] = await req(db, 'files');
    expect(stored).toMatchObject({ key, index: 0 });
    expect(new TextDecoder().decode(await decrypt(aes, stored.iv, stored.data, `capture:${key}:file:0`))).toBe('PDF-BYTES-1234');
    // A record cannot be swapped into another slot: the key and index are bound as associated data.
    await expect(decrypt(aes, stored.iv, stored.data, `capture:${key}:file:1`)).rejects.toThrow();
    db.close();
  });

  it('reuses the one per-browser key and gives every share its own key and iv', async () => {
    const factory = new IDBFactory();
    const a = await share.storeShare(share.parseShare([['text', 'one']]).share, { indexedDB: factory });
    const b = await share.storeShare(share.parseShare([['text', 'two']]).share, { indexedDB: factory });
    expect(a).not.toBe(b);
    const db = await openDb(factory);
    expect(await req(db, 'keys')).toHaveLength(1);
    const records = await req(db, 'captures');
    expect(records).toHaveLength(2);
    expect(Buffer.from(records[0].iv).equals(Buffer.from(records[1].iv))).toBe(false);
    db.close();
  });

  it('cleans a hostile file name and media type before they are stored', async () => {
    const factory = new IDBFactory();
    const parsed = share.parseShare([['files', file('..\\..\\evil/<name>‮.txt', 'x', 'TEXT/Plain; charset=utf-8')], ['files', file('', 'y', 'not a type')]]);
    const key = await share.storeShare(parsed.share, { indexedDB: factory });
    const db = await openDb(factory);
    const [record] = await req(db, 'captures');
    const [{ key: aes }] = await req(db, 'keys');
    const payload = JSON.parse(new TextDecoder().decode(await decrypt(aes, record.iv, record.data, `capture:${key}:payload`)));
    expect(payload.files.map((f: any) => [f.name, f.type])).toEqual([['.._.._evil_<name>.txt', 'text/plain'], ['shared-file-2', 'application/octet-stream']]);
    db.close();
  });
});

describe('receiveShare: the answer', () => {
  const run = async (request: unknown, factory = new IDBFactory()) => {
    const response: Response = await share.receiveShare(request, { indexedDB: factory });
    return { response, factory, location: response.headers.get('location') ?? '' };
  };

  it('answers 303 to the capture page with the new key, writes the record and never touches the network', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { response, factory, location } = await run(post(formOf({ title: 'T', text: 'Look https://example.com/a', files: file('a.txt', 'abc') })));
    expect(response.status).toBe(303);
    const key = new URL(location).searchParams.get('shared') as string;
    expect(new URL(location).origin + new URL(location).pathname).toBe(`${ORIGIN}/savesphere/capture`);
    expect(key).toMatch(KEY_RE);
    expect(location).not.toMatch(/Look|example|a\.txt/);
    const db = await openDb(factory);
    expect((await req(db, 'captures')).map((r) => r.key)).toEqual([key]);
    expect(await req(db, 'files')).toHaveLength(1);
    db.close();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('answers a closed error code and writes nothing for an empty or hostile share', async () => {
    const empty = await run(post(formOf({ title: ' ' })));
    expect(empty.response.status).toBe(303);
    expect(empty.location).toBe(`${ORIGIN}/savesphere/capture?share-error=empty`);
    const hostile = await run(post(formOf({ text: 'x'.repeat(256 * 1024 + 1) })));
    expect(hostile.location).toBe(`${ORIGIN}/savesphere/capture?share-error=too-large`);
    const files = await run(post(formOf({ files: Array.from({ length: 51 }, (_, i) => file(`f${i}`, 'x')) })));
    expect(files.location).toBe(`${ORIGIN}/savesphere/capture?share-error=too-many`);
    // Nothing was opened, so nothing was created.
    expect(await (empty.factory.databases?.() ?? [])).toEqual([]);
  });

  it('refuses an oversize body by its declared length without reading it', async () => {
    const formData = vi.fn();
    const { location } = await run({ url: `${ORIGIN}/savesphere/share-target`, method: 'POST', headers: new Headers({ 'content-length': String(200 * 1024 * 1024) }), formData });
    expect(location).toBe(`${ORIGIN}/savesphere/capture?share-error=too-large`);
    expect(formData).not.toHaveBeenCalled();
  });

  it('answers unreadable for a body that is not a form, and storage when the browser has no room', async () => {
    const notAForm = new Request(`${ORIGIN}/savesphere/share-target`, { method: 'POST', body: 'plain', headers: { 'content-type': 'text/plain' } });
    expect((await run(notAForm)).location).toBe(`${ORIGIN}/savesphere/capture?share-error=unreadable`);

    const full = { open: () => { throw Object.assign(new Error('full'), { name: 'QuotaExceededError' }); } } as unknown as IDBFactory;
    const result = await run(post(formOf({ text: 'hello' })), full);
    expect(result.location).toBe(`${ORIGIN}/savesphere/capture?share-error=storage`);
    expect(result.response.status).toBe(303);
  });
});
