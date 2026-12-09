import { describe, expect, it, vi } from 'vitest';
import worker, { HUB_TIMEOUT_MS, MAX_MESSAGE_BYTES, cloudflareAuthVerdict, handleEmail, headerSafe, readCapped } from './email-worker.js';
import type { EmailEnv, EmailMessage } from './email-worker.js';

/**
 * The Email Worker against a fake message, env and fetch (the Worker runtime is not available here, and no network is used): the verdict
 * normalisation, the request the Hub receives, and above all which outcomes throw (a temporary 4xx for the sender) and which reject.
 */
const enc = (text: string): Uint8Array => new TextEncoder().encode(text);
const CF = 'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=example.org; spf=pass smtp.mailfrom=a@example.org; dmarc=pass header.from=example.org\r\n';
const BODY = 'From: Alice <alice@example.org>\r\nTo: save@example.net\r\nSubject: hi\r\nMessage-ID: <1@example.org>\r\n\r\nHello\r\n';
const mail = (head = CF, body = BODY): Uint8Array => enc(head + body);

function streamOf(bytes: Uint8Array, chunk = 1024): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= bytes.byteLength) { controller.close(); return; }
      controller.enqueue(bytes.subarray(at, at + chunk));
      at += chunk;
    },
  });
}

interface FakeMessage extends EmailMessage { rejected: string[]; forwarded: string[] }
function fakeMessage(bytes: Uint8Array, over: { from?: string; to?: string; forwardFails?: boolean } = {}): FakeMessage {
  const rejected: string[] = [];
  const forwarded: string[] = [];
  return {
    from: over.from ?? 'alice@example.org', to: over.to ?? 'save@example.net', raw: streamOf(bytes), rawSize: bytes.byteLength,
    rejected, forwarded,
    setReject: (reason: string) => { rejected.push(reason); },
    forward: (to: string) => (over.forwardFails === true ? Promise.reject(new Error('forward failed')) : (forwarded.push(to), Promise.resolve())),
  };
}

const env: EmailEnv = { HUB_URL: 'https://hub.example.net/', INGEST_TOKEN: 'dit_secret_value' };
type Call = { url: string; init: RequestInit };
const replying = (status: number): { calls: Call[]; fetch: (url: string, init: RequestInit) => Promise<Response> } => {
  const calls: Call[] = [];
  return { calls, fetch: (url, init) => { calls.push({ url, init }); return Promise.resolve(new Response(status === 204 ? null : '{}', { status })); } };
};

describe('cloudflareAuthVerdict', () => {
  it('reads the first Authentication-Results field from mx.cloudflare.net', () => {
    expect(cloudflareAuthVerdict(mail())).toBe('dmarc=pass');
    for (const result of ['fail', 'none'] as const) expect(cloudflareAuthVerdict(mail(`Authentication-Results: mx.cloudflare.net; dmarc=${result}\r\n`))).toBe(`dmarc=${result}`);
    expect(cloudflareAuthVerdict(mail('authentication-results : MX.Cloudflare.NET 1; dmarc=PASS (policy=none)\r\n'))).toBe('dmarc=pass');
    expect(cloudflareAuthVerdict(enc('Authentication-Results: mx.cloudflare.net;\r\n dmarc=pass\r\n header.from=example.org\r\n\r\nbody'))).toBe('dmarc=pass');
    expect(cloudflareAuthVerdict(enc(CF.replaceAll('\r\n', '\n') + 'Subject: x\n\nbody'))).toBe('dmarc=pass');
  });

  it('is unavailable when the field is missing, from another authserv-id, or not the first one', () => {
    expect(cloudflareAuthVerdict(mail(''))).toBe('unavailable');
    expect(cloudflareAuthVerdict(mail('Authentication-Results: evil.example; dmarc=pass\r\n'))).toBe('unavailable');
    // A forged pass AFTER Cloudflare's own fail is never read, and a forged first field with another id is not rescued by a later genuine one.
    expect(cloudflareAuthVerdict(mail('Authentication-Results: mx.cloudflare.net; dmarc=fail\r\nAuthentication-Results: mx.cloudflare.net; dmarc=pass\r\n'))).toBe('dmarc=fail');
    expect(cloudflareAuthVerdict(mail('Authentication-Results: evil.example; dmarc=fail\r\nAuthentication-Results: mx.cloudflare.net; dmarc=pass\r\n'))).toBe('unavailable');
    expect(cloudflareAuthVerdict(mail('Received: from x\r\nAuthentication-Results: other.example; dmarc=pass\r\n' + CF))).toBe('unavailable');
  });

  it('ignores a field in the body, and a result hidden in a comment or quoted string', () => {
    expect(cloudflareAuthVerdict(enc('Subject: x\r\n\r\nAuthentication-Results: mx.cloudflare.net; dmarc=pass\r\n'))).toBe('unavailable');
    expect(cloudflareAuthVerdict(mail('Authentication-Results: mx.cloudflare.net; spf=pass (dmarc=pass); dkim=none\r\n'))).toBe('unavailable');
    expect(cloudflareAuthVerdict(mail('Authentication-Results: mx.cloudflare.net; spf=pass reason="; dmarc=pass"\r\n'))).toBe('unavailable');
    expect(cloudflareAuthVerdict(mail('Authentication-Results: mx.cloudflare.net; dkim=pass header.from=dmarc=pass.example\r\n'))).toBe('unavailable');
  });

  it('maps everything outside the closed set, and conflicting results, to unavailable', () => {
    for (const result of ['temperror', 'permerror', 'policy', 'neutral', 'softfail', 'bestguesspass']) expect(cloudflareAuthVerdict(mail(`Authentication-Results: mx.cloudflare.net; dmarc=${result}\r\n`))).toBe('unavailable');
    expect(cloudflareAuthVerdict(mail('Authentication-Results: mx.cloudflare.net; dmarc=pass; dmarc=fail\r\n'))).toBe('unavailable');
    expect(cloudflareAuthVerdict(mail('Authentication-Results: mx.cloudflare.net; dmarc=pass; dmarc=pass\r\n'))).toBe('dmarc=pass');
    expect(cloudflareAuthVerdict(mail('Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass\r\n'))).toBe('unavailable');
    expect(cloudflareAuthVerdict(mail('Authentication-Results: mx.cloudflare.net\r\n'))).toBe('unavailable');
    expect(cloudflareAuthVerdict(new Uint8Array(0))).toBe('unavailable');
  });
});

describe('small helpers', () => {
  it('keeps an envelope address a safe single-line header value', () => {
    expect(headerSafe('alice@example.org')).toBe('alice@example.org');
    expect(headerSafe('a@example.org\r\nx-evil: 1')).toBe('a@example.orgx-evil: 1');
    expect(headerSafe('é中')).toBeNull();
    expect(headerSafe('   ')).toBeNull();
    expect(headerSafe(undefined)).toBeNull();
    expect(headerSafe('a'.repeat(2000))?.length).toBe(998);
  });

  it('reads a stream whole and stops at the cap', async () => {
    expect(await readCapped(streamOf(enc('hello world'), 3), 100)).toEqual(enc('hello world'));
    expect(await readCapped(streamOf(new Uint8Array(100), 10), 100)).toHaveLength(100);
    expect(await readCapped(streamOf(new Uint8Array(101), 10), 100)).toBeNull();
  });
});

describe('the email handler', () => {
  it('posts the raw bytes to the Hub with the bearer token and the four x-dude headers, then finishes on 2xx', async () => {
    const hub = replying(201);
    const bytes = mail();
    const message = fakeMessage(bytes);
    await handleEmail(message, env, hub.fetch);
    expect(hub.calls).toHaveLength(1);
    const { url, init } = hub.calls[0]!;
    expect(url).toBe('https://hub.example.net/api/v1/ingest/mail');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('manual');
    expect(init.body).toEqual(bytes);
    expect(init.headers).toEqual({
      authorization: 'Bearer dit_secret_value', 'content-type': 'message/rfc822', 'x-dude-raw-size': String(bytes.byteLength), 'x-dude-cf-auth': 'dmarc=pass',
      'x-dude-envelope-from': 'alice@example.org', 'x-dude-envelope-to': 'save@example.net',
    });
    expect(message.rejected).toEqual([]);
    expect(message.forwarded).toEqual([]);
  });

  it('sends unavailable when the first Authentication-Results is not Cloudflare, and omits an empty envelope header', async () => {
    const hub = replying(200);
    await handleEmail(fakeMessage(mail('Authentication-Results: evil.example; dmarc=pass\r\n'), { from: '', to: 'é' }), env, hub.fetch);
    const headers = hub.calls[0]!.init.headers as Record<string, string>;
    expect(headers['x-dude-cf-auth']).toBe('unavailable');
    expect(headers).not.toHaveProperty('x-dude-envelope-from');
    expect(headers).not.toHaveProperty('x-dude-envelope-to');
  });

  it('treats a 2xx drop as done (no bounce)', async () => {
    const message = fakeMessage(mail());
    await expect(handleEmail(message, env, replying(200).fetch)).resolves.toBeUndefined();
    expect(message.rejected).toEqual([]);
  });

  it('THROWS on every transient failure so the sender gets a temporary 4xx, and never rejects', async () => {
    for (const status of [500, 502, 503, 504, 401, 403, 429, 400, 404, 409, 302]) {
      const message = fakeMessage(mail());
      await expect(handleEmail(message, env, replying(status).fetch), String(status)).rejects.toThrow();
      expect(message.rejected, String(status)).toEqual([]);
      expect(message.forwarded, String(status)).toEqual([]);
    }
    const message = fakeMessage(mail());
    await expect(handleEmail(message, env, () => Promise.reject(new TypeError('network down')))).rejects.toThrow();
    expect(message.rejected).toEqual([]);
  });

  it('rejects permanently ONLY for a Hub 413 (and for a message over 25 MiB, which the Hub would also refuse)', async () => {
    const message = fakeMessage(mail());
    await expect(handleEmail(message, env, replying(413).fetch)).resolves.toBeUndefined();
    expect(message.rejected).toEqual(['Message too large']);

    const hub = replying(200);
    const big = fakeMessage(new Uint8Array(MAX_MESSAGE_BYTES + 1));
    await handleEmail(big, env, hub.fetch);
    expect(big.rejected).toEqual(['Message too large']);
    expect(hub.calls).toHaveLength(0);
  });

  it('aborts a Hub that does not answer after the timeout and throws', async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const hanging = (_url: string, init: RequestInit): Promise<Response> => new Promise((_resolve, reject) => {
        signal = init.signal as AbortSignal;
        signal.addEventListener('abort', () => { reject(new DOMException('aborted', 'AbortError')); });
      });
      const message = fakeMessage(mail());
      const result = handleEmail(message, env, hanging).then(() => 'resolved', (error: unknown) => (error as Error).message);
      await vi.advanceTimersByTimeAsync(HUB_TIMEOUT_MS - 1);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal?.aborted).toBe(true);
      expect(await result).toBe('The Hub did not answer.');
      expect(message.rejected).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('ON_FAILURE=forward forwards on a transient failure instead of throwing, but still rejects a 413 and still throws when it cannot forward', async () => {
    const forwardEnv: EmailEnv = { ...env, ON_FAILURE: 'forward', FORWARD_TO: 'me@example.org' };
    for (const status of [503, 401, 429]) {
      const message = fakeMessage(mail());
      await handleEmail(message, forwardEnv, replying(status).fetch);
      expect(message.forwarded, String(status)).toEqual(['me@example.org']);
    }
    const network = fakeMessage(mail());
    await handleEmail(network, forwardEnv, () => Promise.reject(new TypeError('down')));
    expect(network.forwarded).toEqual(['me@example.org']);

    const ok = fakeMessage(mail());
    await handleEmail(ok, forwardEnv, replying(201).fetch);
    expect(ok.forwarded).toEqual([]);

    const tooLarge = fakeMessage(mail());
    await handleEmail(tooLarge, forwardEnv, replying(413).fetch);
    expect([tooLarge.rejected, tooLarge.forwarded]).toEqual([['Message too large'], []]);

    await expect(handleEmail(fakeMessage(mail(), { forwardFails: true }), forwardEnv, replying(503).fetch)).rejects.toThrow('forward failed');
    // Forward mode without a destination, or the default mode, throws.
    await expect(handleEmail(fakeMessage(mail()), { ...env, ON_FAILURE: 'forward' }, replying(503).fetch)).rejects.toThrow();
    await expect(handleEmail(fakeMessage(mail()), { ...env, ON_FAILURE: 'retry', FORWARD_TO: 'me@example.org' }, replying(503).fetch)).rejects.toThrow();
  });

  it('exposes the handler as the default export', async () => {
    expect(typeof worker.email).toBe('function');
    expect(Object.keys(worker)).toEqual(['email']);
  });
});
