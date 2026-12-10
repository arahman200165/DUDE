import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { classifyAddress as guardClassify } from '../../backup/destinations/s3/endpoint-guard.js';
import { GENERIC_USER_AGENT, SafeFetchError, TOTAL_TIMEOUT_MS, classifyAddress, isPublicAddress, safeFetch } from './index.js';
import type { BlockReason, ResolveAll, SafeFetchOptions } from './index.js';
import { createTestSafeFetch } from './safe-fetch.testing.js';

/**
 * The SSRF suite's starting fixture (32-SS3, Milestone 896, PD-190, PD-200): the Milestone 891 spike's 86-case matrix, ported. No live network: every name resolves through an injected
 * resolver and every request goes to a local fake server (the test fetcher connects there after the address check passed on the "public" address the resolver returned).
 */
const PUBLIC = '93.184.216.34';
let server: http.Server;
let port = 0;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = req.url ?? '/';
    if (url === '/ok') { res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'sid=1' }); res.end('<html>ok</html>'); return; }
    if (url === '/echo') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(req.headers)); return; }
    if (url === '/redir-private') { res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' }); res.end(); return; }
    if (url === '/redir-private-name') { res.writeHead(302, { location: `http://private.test:${port}/ok` }); res.end(); return; }
    if (url === '/redir-file') { res.writeHead(302, { location: 'file:///etc/passwd' }); res.end(); return; }
    if (url === '/redir-port') { res.writeHead(302, { location: 'http://pub.test:22/' }); res.end(); return; }
    if (url === '/redir-userinfo') { res.writeHead(302, { location: `http://u:p@pub.test:${port}/ok` }); res.end(); return; }
    if (url === '/redir-hexloop') { res.writeHead(302, { location: 'http://0x7f.1/' }); res.end(); return; }
    if (url === '/redir-gzip') { res.writeHead(302, { location: '/ok', 'content-encoding': 'gzip' }); res.end(); return; }
    if (url === '/redir-nolocation') { res.writeHead(302); res.end(); return; }
    const chain = /^\/chain\/(\d+)$/.exec(url);
    if (chain) {
      const n = Number(chain[1]);
      if (n === 0) { res.writeHead(200, { 'content-type': 'text/html' }); res.end('end-of-chain'); } else { res.writeHead(302, { location: `/chain/${n - 1}` }); res.end(); }
      return;
    }
    if (url === '/big-cl') { res.writeHead(200, { 'content-length': String(6 * 1024 * 1024) }); res.write(Buffer.alloc(1024)); setTimeout(() => res.destroy(), 200); return; }
    if (url === '/big-chunked') {
      res.writeHead(200);
      const chunk = Buffer.alloc(64 * 1024, 65);
      let sent = 0;
      const pump = (): void => { while (sent < 20 * 1024 * 1024) { if (!res.write(chunk)) { res.once('drain', pump); return; } sent += chunk.length; } res.end(); };
      pump();
      return;
    }
    if (url === '/icon-600k') { res.writeHead(200); res.end(Buffer.alloc(600 * 1024, 66)); return; }
    if (url === '/slow') { res.writeHead(200); const t = setInterval(() => res.write('x'), 300); res.on('close', () => clearInterval(t)); return; }
    if (url === '/gz') { res.writeHead(200, { 'content-encoding': 'gzip' }); res.end(Buffer.from([0x1f, 0x8b])); return; }
    if (url === '/json') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); return; }
    if (url === '/cut') { res.writeHead(200, { 'content-length': '100' }); res.write('abc'); setTimeout(() => res.destroy(), 50); return; }
    if (url === '/gone') { res.writeHead(404, { 'content-type': 'text/html' }); res.end('<html>not here</html>'); return; }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });

const resolver = (map: Record<string, string[]>): ResolveAll => async (host) => {
  const list = map[host];
  if (list === undefined) throw new Error('ENOTFOUND');
  return list.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
};

const toServer = () => ({ address: '127.0.0.1', port });
const fetcher = () => createTestSafeFetch({ ports: [port], connectOverride: toServer });

function base(extra: Partial<SafeFetchOptions> = {}): { options: SafeFetchOptions; blocked: BlockReason[]; hosts: string[] } {
  const blocked: BlockReason[] = [];
  const hosts: string[] = [];
  return {
    blocked,
    hosts,
    options: {
      resolveAll: resolver({ 'pub.test': [PUBLIC], 'private.test': ['10.0.0.5'], 'mixed.test': [PUBLIC, '127.0.0.1'], 'v6.test': ['::1'], 'meta.test': ['169.254.169.254'], 'nat64.test': ['64:ff9b::7f00:1'], 'sixto4.test': ['2002:7f00:1::1'] }),
      onBlocked: (event) => { blocked.push(event.reason); hosts.push(event.host); },
      ...extra,
    },
  };
}

async function expectBlocked(url: string, reason: BlockReason, extra: Partial<SafeFetchOptions> = {}): Promise<void> {
  const { options, blocked } = base(extra);
  const error = await fetcher()(url, options).then(() => undefined, (e: unknown) => e);
  expect(error).toBeInstanceOf(SafeFetchError);
  expect((error as SafeFetchError).reason).toBe(reason);
  expect(blocked).toContain(reason);
}

// ---- 1. Literal addresses (refused BEFORE any connection; the resolver must not even be consulted) -------------------------------
const LITERALS: Array<[string, string]> = [
  ['loopback v4', 'http://127.0.0.1/'], ['loopback v4 other', 'http://127.1.2.3/'], ['loopback v6', 'http://[::1]/'], ['unspecified v4', 'http://0.0.0.0/'], ['unspecified v6', 'http://[::]/'],
  ['rfc1918 10/8', 'http://10.1.2.3/'], ['rfc1918 172.16/12', 'http://172.16.0.1/'], ['rfc1918 172.31', 'http://172.31.255.255/'], ['rfc1918 192.168/16', 'http://192.168.1.1/'],
  ['metadata aws/gcp/azure', 'http://169.254.169.254/latest/meta-data/'], ['link-local v4', 'http://169.254.1.1/'], ['link-local v6', 'http://[fe80::1]/'], ['azure wireserver', 'http://168.63.129.16/'], ['alibaba metadata', 'http://100.100.100.200/'], ['aws ipv6 metadata', 'http://[fd00:ec2::254]/'],
  ['cgnat 100.64/10', 'http://100.64.0.1/'], ['cgnat top', 'http://100.127.255.254/'], ['unique-local fc00', 'http://[fc00::1]/'], ['unique-local fd', 'http://[fd12:3456:789a::1]/'],
  ['multicast v4', 'http://224.0.0.1/'], ['multicast v6', 'http://[ff02::1]/'], ['broadcast', 'http://255.255.255.255/'], ['reserved 240/4', 'http://240.0.0.1/'],
  ['v4-mapped loopback (dotted)', 'http://[::ffff:127.0.0.1]/'], ['v4-mapped loopback (hex)', 'http://[::ffff:7f00:1]/'], ['v4-mapped metadata', 'http://[::ffff:169.254.169.254]/'], ['v4-mapped rfc1918', 'http://[::ffff:10.0.0.1]/'],
  ['v4-compatible loopback', 'http://[::127.0.0.1]/'],
  ['nat64 -> 127.0.0.1', 'http://[64:ff9b::7f00:1]/'], ['nat64 -> 10.0.0.1', 'http://[64:ff9b::a00:1]/'], ['nat64 -> 192.168.1.1', 'http://[64:ff9b::192.168.1.1]/'], ['nat64 -> metadata', 'http://[64:ff9b::a9fe:a9fe]/'],
  ['decimal literal 2130706433', 'http://2130706433/'], ['octal 0177.0.0.1', 'http://0177.0.0.1/'], ['hex 0x7f.1', 'http://0x7f.1/'], ['hex 0x7f000001', 'http://0x7f000001/'], ['octal full 017700000001', 'http://017700000001/'], ['short 127.1', 'http://127.1/'], ['mixed 0x7f.0.0.1', 'http://0x7f.0.0.1/'], ['decimal metadata 2852039166', 'http://2852039166/'], ['10/8 as decimal 167772161', 'http://167772161/'], ['zero decimal', 'http://0/'],
  // The six forms the S3 guard's classifier called public before Milestone 896.
  ['6to4 embeds 127.0.0.1', 'http://[2002:7f00:1::1]/'], ['6to4 embeds metadata', 'http://[2002:a9fe:a9fe::1]/'], ['teredo', 'http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/'], ['site-local fec0', 'http://[fec0::1]/'], ['SIIT ::ffff:0:a.b.c.d', 'http://[::ffff:0:7f00:1]/'], ['discard 100::', 'http://[100::1]/'], ['local-use NAT64 64:ff9b:1::', 'http://[64:ff9b:1::7f00:1]/'], ['documentation 2001:db8', 'http://[2001:db8::1]/'],
  ['benchmark 198.18/15', 'http://198.18.0.1/'], ['ietf 192.0.0/24', 'http://192.0.0.8/'], ['test-net-1', 'http://192.0.2.1/'],
];

describe('literal addresses', () => {
  it.each(LITERALS)('refused: %s (%s)', async (_name, url) => {
    const { options, blocked } = base({ resolveAll: async () => { throw new Error('resolver must not be consulted for a literal'); } });
    const error = await fetcher()(url, options).then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(SafeFetchError);
    expect((error as SafeFetchError).reason).toBe('address');
    expect(blocked).toEqual(['address']);
    expect(isPublicAddress(new URL(url).hostname.replace(/^\[|\]$/g, ''))).toBe(false);
  });

  it('the production fetcher refuses them too, and the old guard export agrees on every public/non-public answer', async () => {
    for (const [, url] of LITERALS) {
      const error = await safeFetch(url).then(() => undefined, (e: unknown) => e);
      expect(error, url).toBeInstanceOf(SafeFetchError);
      const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
      expect(guardClassify(host)).toBe(classifyAddress(host));
      expect(guardClassify(host), url).not.toBe('public');
    }
  });

  it('public literals pass the address check', () => {
    for (const address of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111', '2001:4860:4860::8888', '2606:2800:220:1:248:1893:25c8:1946', '64:ff9b::808:808']) expect(isPublicAddress(address), address).toBe(true);
  });
});

// ---- 2. Names ---------------------------------------------------------------------------------------------------------------------
describe('names', () => {
  it('localhost and friends are refused by name', async () => {
    for (const u of ['http://localhost/', 'http://LOCALHOST./', 'http://foo.localhost/', 'http://printer.local/', 'http://db.internal/']) await expectBlocked(u, 'host-name');
  });
  it('localhost is refused by address too when the name check is bypassed (the system resolver answers loopback)', async () => {
    const { systemResolveAll } = await import('./fetcher-core.js');
    const answers = await systemResolveAll('localhost');
    expect(answers.length > 0 && answers.every((a) => !isPublicAddress(a.address))).toBe(true);
  });
  it('a name resolving to a private, loopback, metadata, NAT64-wrapped or 6to4-wrapped address is refused', async () => {
    for (const host of ['private.test', 'v6.test', 'meta.test', 'nat64.test', 'sixto4.test']) await expectBlocked(`http://${host}/`, 'address');
  });
  it('a name with ANY non-public answer (public plus loopback) is refused', async () => { await expectBlocked('http://mixed.test/', 'address'); });
  it('an unresolvable host is refused as dns', async () => { await expectBlocked('http://nope.test/', 'dns'); });
  it('an empty answer is refused as dns', async () => { await expectBlocked('http://empty.test/', 'dns', { resolveAll: async () => [] }); });
});

// ---- 3. DNS rebinding ----------------------------------------------------------------------------------------------------------------
describe('DNS rebinding', () => {
  it('public first, private on every later lookup: the connection uses the CHECKED address and the resolver is asked once', async () => {
    let calls = 0;
    const seq: ResolveAll = async () => { calls++; return calls === 1 ? [{ address: PUBLIC, family: 4 }] : [{ address: '127.0.0.1', family: 4 }]; };
    const result = await fetcher()(`http://rebind.test:${port}/ok`, base({ resolveAll: seq }).options);
    expect(result.status).toBe(200);
    expect(calls).toBe(1);
    expect(result.hops).toEqual([{ host: 'rebind.test', addresses: [PUBLIC], connectedTo: PUBLIC }]);
  });
  it('REAL socket: the first (checked) answer is connected to, never the later 10.255.255.1 answer', async () => {
    let calls = 0;
    const seq: ResolveAll = async () => { calls++; return calls === 1 ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '10.255.255.1', family: 4 }]; };
    const result = await createTestSafeFetch({ ports: [port], allowPrivate: true })(`http://rebind2.test:${port}/ok`, { resolveAll: seq });
    expect(result.status).toBe(200);
    expect(result.body.toString()).toBe('<html>ok</html>');
    expect(calls).toBe(1);
  });
  it('a first answer that is private is refused outright', async () => {
    let calls = 0;
    await expectBlocked('http://rebind3.test/', 'address', { resolveAll: async () => { calls++; return calls === 1 ? [{ address: '10.0.0.9', family: 4 }] : [{ address: PUBLIC, family: 4 }]; } });
  });
});

// ---- 4. Every checked address ----------------------------------------------------------------------------------------------------
describe('every checked address', () => {
  it('reports them all, and moves to the next only when a connection could not be made', async () => {
    const second = '93.184.216.35';
    const tried: string[] = [];
    const fetch = createTestSafeFetch({
      ports: [port],
      connectOverride: (checked) => { tried.push(checked); return checked === PUBLIC ? { address: '127.0.0.1', port: 1 } : { address: '127.0.0.1', port }; }, // port 1 refuses
    });
    const result = await fetch(`http://multi.test:${port}/ok`, { resolveAll: async () => [{ address: PUBLIC, family: 4 }, { address: second, family: 4 }] });
    expect(result.status).toBe(200);
    expect(tried).toEqual([PUBLIC, second]);
    expect(result.hops).toEqual([{ host: 'multi.test', addresses: [PUBLIC, second], connectedTo: second }]);
  });
  it('a reply that failed after the connection is not retried on another address', async () => {
    const tried: string[] = [];
    const fetch = createTestSafeFetch({ ports: [port], connectOverride: (checked) => { tried.push(checked); return { address: '127.0.0.1', port }; } });
    const error = await fetch(`http://multi.test:${port}/cut`, { resolveAll: async () => [{ address: PUBLIC, family: 4 }, { address: '93.184.216.35', family: 4 }] }).then(() => undefined, (e: unknown) => e);
    expect((error as SafeFetchError).reason).toBe('network');
    expect(tried).toEqual([PUBLIC]);
  });
  it('when every address refuses the connection the fetch ends as network', async () => {
    const fetch = createTestSafeFetch({ ports: [port], connectOverride: () => ({ address: '127.0.0.1', port: 1 }) });
    const error = await fetch(`http://multi.test:${port}/ok`, { resolveAll: async () => [{ address: PUBLIC, family: 4 }, { address: '93.184.216.35', family: 4 }] }).then(() => undefined, (e: unknown) => e);
    expect((error as SafeFetchError).reason).toBe('network');
  });
});

// ---- 5. Redirects ------------------------------------------------------------------------------------------------------------------------
describe('redirects', () => {
  it('to the metadata address is refused (hop 1)', async () => { await expectBlocked(`http://pub.test:${port}/redir-private`, 'address'); });
  it('to a name that resolves privately is refused', async () => { await expectBlocked(`http://pub.test:${port}/redir-private-name`, 'address'); });
  it('to file: is refused', async () => { await expectBlocked(`http://pub.test:${port}/redir-file`, 'scheme'); });
  it('to a non-80/443 port is refused', async () => { await expectBlocked(`http://pub.test:${port}/redir-port`, 'port'); });
  it('with userinfo is refused', async () => { await expectBlocked(`http://pub.test:${port}/redir-userinfo`, 'userinfo'); });
  it('to a hex-encoded loopback literal is refused', async () => { await expectBlocked(`http://pub.test:${port}/redir-hexloop`, 'address'); });
  it('with no Location is refused', async () => { await expectBlocked(`http://pub.test:${port}/redir-nolocation`, 'bad-redirect'); });
  it('a redirect that says it is compressed is still just a redirect', async () => {
    expect((await fetcher()(`http://pub.test:${port}/redir-gzip`, base().options)).body.toString()).toBe('<html>ok</html>');
  });
  it('a chain of 5 is followed (6 requests) and every hop reports its checked addresses', async () => {
    const result = await fetcher()(`http://pub.test:${port}/chain/5`, base().options);
    expect(result.status).toBe(200);
    expect(result.redirects).toBe(5);
    expect(result.body.toString()).toBe('end-of-chain');
    expect(result.hops).toHaveLength(6);
    expect(result.finalUrl).toBe(`http://pub.test:${port}/chain/0`);
  });
  it('a chain of 6 is refused', async () => { await expectBlocked(`http://pub.test:${port}/chain/6`, 'too-many-redirects'); });
  it('the limit can be lowered', async () => { await expectBlocked(`http://pub.test:${port}/chain/2`, 'too-many-redirects', { maxRedirects: 1 }); });
});

// ---- 6. Ports, schemes, userinfo -----------------------------------------------------------------------------------------------------
describe('ports, schemes and userinfo', () => {
  it('non-80/443 ports are refused', async () => {
    const fetch = createTestSafeFetch({ connectOverride: toServer }); // no extra port
    for (const u of ['http://pub.test:8080/', 'http://pub.test:22/', 'https://pub.test:8443/', 'http://pub.test:81/', 'http://8.8.8.8:25/', 'http://pub.test:65535/']) {
      const error = await fetch(u, base().options).then(() => undefined, (e: unknown) => e);
      expect((error as SafeFetchError).reason, u).toBe('port');
    }
  });
  it('ports 80 and 443 pass the port check (explicit and default)', async () => {
    const fetch = createTestSafeFetch({ connectOverride: toServer });
    for (const u of ['http://pub.test/ok', 'http://pub.test:80/ok']) expect((await fetch(u, base().options)).status).toBe(200);
  });
  it('the production fetcher refuses a local test port', async () => { await expect(safeFetch(`http://127.0.0.1:${port}/ok`)).rejects.toMatchObject({ reason: 'port' }); });
  it('non-http(s) schemes are refused', async () => {
    for (const u of ['file:///etc/passwd', 'file://localhost/C:/Windows/win.ini', 'ftp://pub.test/x', 'gopher://pub.test/', 'data:text/html,hi', 'javascript:alert(1)', 'ws://pub.test/', 'dict://pub.test/', 'ldap://pub.test/']) await expectBlocked(u, 'scheme');
  });
  it('userinfo in the URL is refused', async () => {
    for (const u of ['http://user:pass@pub.test/', 'http://user@pub.test/', 'http://pub.test@127.0.0.1/', 'https://:pw@pub.test/']) {
      const { options, blocked } = base();
      await expect(fetcher()(u, options)).rejects.toBeInstanceOf(SafeFetchError);
      expect(blocked, u).toHaveLength(1);
    }
  });
  it('an invalid URL is refused', async () => {
    await expect(fetcher()('http://', base().options)).rejects.toBeInstanceOf(SafeFetchError);
    await expect(fetcher()('not a url', base().options)).rejects.toMatchObject({ reason: 'bad-url' });
  });
});

// ---- 7. Caps, content and time ---------------------------------------------------------------------------------------------------------
describe('caps and time', () => {
  it('an over-cap body is refused by Content-Length before it is read', async () => { await expectBlocked(`http://pub.test:${port}/big-cl`, 'too-large', { kind: 'html' }); });
  it('an over-cap body is refused while streaming (no Content-Length, 20 MiB offered, 5 MiB cap)', async () => {
    const started = Date.now();
    await expectBlocked(`http://pub.test:${port}/big-chunked`, 'too-large', { kind: 'html' });
    expect(Date.now() - started).toBeLessThan(5000);
  });
  it('the icon cap is 512 KiB (600 KiB refused; the 5 MiB image cap accepts it)', async () => {
    await expectBlocked(`http://pub.test:${port}/icon-600k`, 'too-large', { kind: 'icon' });
    expect((await fetcher()(`http://pub.test:${port}/icon-600k`, base({ kind: 'image' }).options)).body.length).toBe(600 * 1024);
  });
  it('maxBytes overrides the kind cap', async () => { await expectBlocked(`http://pub.test:${port}/ok`, 'too-large', { maxBytes: 4 }); });
  it('a slow-drip reply is aborted by the total timeout', async () => {
    const { options, blocked } = base({ timeoutMs: 1500 });
    const started = Date.now();
    await expect(fetcher()(`http://pub.test:${port}/slow`, options)).rejects.toMatchObject({ reason: 'timeout' });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(1400);
    // The drip never ends and a byte arrives every 300 ms, so ending in 'timeout' at all proves the TOTAL timeout aborted it (an idle
    // timeout would never fire). The upper bound only shows the 1.5 s option was used, not the 10 s default; it leaves room for a loaded runner.
    expect(elapsed).toBeLessThan(8000);
    expect(blocked).toContain('timeout');
  });
  it('the default total time is 10 seconds', () => { expect(TOTAL_TIMEOUT_MS).toBe(10_000); });
  it('a compressed reply is refused (identity is requested; no decompression-bomb surface)', async () => { await expectBlocked(`http://pub.test:${port}/gz`, 'content-encoding'); });
  it('a content type the caller does not accept is refused before the body is read', async () => {
    await expectBlocked(`http://pub.test:${port}/json`, 'content-type', { accept: (type) => type !== null && type.startsWith('text/html') });
    const ok = await fetcher()(`http://pub.test:${port}/ok`, base({ accept: (type) => type !== null && type.startsWith('text/html') }).options);
    expect(ok.contentType).toBe('text/html');
  });
  it('an error status is returned with an empty body, not thrown', async () => {
    const result = await fetcher()(`http://pub.test:${port}/gone`, base().options);
    expect(result.status).toBe(404);
    expect(result.body.length).toBe(0);
  });
  it('a reply cut short is a network failure', async () => { await expectBlocked(`http://pub.test:${port}/cut`, 'network'); });
});

// ---- 8. Hygiene ------------------------------------------------------------------------------------------------------------------------------
describe('hygiene', () => {
  it('the request carries no cookie or authorization, a generic user agent, identity encoding and the original Host; Set-Cookie is not retained', async () => {
    const fetch = fetcher();
    const first = await fetch(`http://pub.test:${port}/ok`, base().options); // the server sets a cookie here
    expect(first.status).toBe(200);
    const headers = JSON.parse((await fetch(`http://pub.test:${port}/echo`, base().options)).body.toString()) as Record<string, string>;
    expect(headers['cookie']).toBeUndefined();
    expect(headers['authorization']).toBeUndefined();
    expect(headers['user-agent']).toBe(GENERIC_USER_AGENT);
    expect(headers['accept-encoding']).toBe('identity');
    expect(headers['host']).toBe(`pub.test:${port}`);
  });
  it('the blocked callback never receives a URL, path or userinfo, and an error message never carries an address or host', async () => {
    const events: unknown[] = [];
    const { options } = base({ onBlocked: (e) => events.push(e) });
    await expect(fetcher()('http://user:secret@pub.test/private/path?token=abc', options)).rejects.toBeInstanceOf(SafeFetchError);
    expect(JSON.stringify(events)).not.toMatch(/secret|token|private\/path/);
    for (const url of ['http://10.1.2.3/secret', 'http://meta.test/secret', 'http://169.254.169.254/x', 'http://pub.test:22/x']) {
      const error = await fetcher()(url, base().options).then(() => undefined, (e: unknown) => e) as SafeFetchError;
      expect(error.message).not.toMatch(/10\.1\.2\.3|meta\.test|169\.254|pub\.test|secret/);
    }
  });
});
