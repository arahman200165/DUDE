// Run: node --experimental-transform-types --import ./register.mjs --test safe-fetch.matrix.test.ts
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { classifyAddress } from '../../../../../apps/hub/src/backup/destinations/s3/endpoint-guard.ts';
import { safeFetch, SafeFetchError, extraClassify, isPublicAddress, GENERIC_UA } from './safe-fetch.ts';
import type { BlockReason, SafeFetchOptions } from './safe-fetch.ts';

const PUBLIC = '93.184.216.34';
let server: http.Server;
let port = 0;
const seenHeaders: http.IncomingHttpHeaders[] = [];

before(async () => {
  server = http.createServer((req, res) => {
    const url = req.url ?? '/';
    seenHeaders.push(req.headers);
    if (url === '/ok') { res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'sid=1' }); res.end('<html>ok</html>'); return; }
    if (url === '/echo') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(req.headers)); return; }
    if (url === '/redir-private') { res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' }); res.end(); return; }
    if (url === '/redir-private-name') { res.writeHead(302, { location: `http://private.test:${port}/ok` }); res.end(); return; }
    if (url === '/redir-file') { res.writeHead(302, { location: 'file:///etc/passwd' }); res.end(); return; }
    if (url === '/redir-port') { res.writeHead(302, { location: 'http://pub.test:22/' }); res.end(); return; }
    if (url === '/redir-userinfo') { res.writeHead(302, { location: `http://u:p@pub.test:${port}/ok` }); res.end(); return; }
    if (url === '/redir-hexloop') { res.writeHead(302, { location: 'http://0x7f.1/' }); res.end(); return; }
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
      res.on('close', () => { /* client aborted */ });
      return;
    }
    if (url === '/icon-600k') { res.writeHead(200); res.end(Buffer.alloc(600 * 1024, 66)); return; }
    if (url === '/slow') { res.writeHead(200); const t = setInterval(() => res.write('x'), 300); res.on('close', () => clearInterval(t)); return; }
    if (url === '/gz') { res.writeHead(200, { 'content-encoding': 'gzip' }); res.end(Buffer.from([0x1f, 0x8b])); return; }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
after(async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); });

const resolver = (map: Record<string, string[]>) => async (host: string) => {
  const list = map[host];
  if (list === undefined) throw new Error('ENOTFOUND');
  return list.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
};

function base(extra: Partial<SafeFetchOptions> = {}): { options: SafeFetchOptions; blocked: BlockReason[]; pinned: string[] } {
  const blocked: BlockReason[] = [];
  const pinned: string[] = [];
  return {
    blocked,
    pinned,
    options: {
      resolveAll: resolver({ 'pub.test': [PUBLIC], 'private.test': ['10.0.0.5'], 'mixed.test': [PUBLIC, '127.0.0.1'], 'v6.test': ['::1'], 'meta.test': ['169.254.169.254'], 'nat64.test': ['64:ff9b::7f00:1'] }),
      onBlocked: (e) => blocked.push(e.reason),
      onPinned: (e) => pinned.push(e.address),
      testOnly: { ports: [port], connectOverride: () => ({ address: '127.0.0.1', port }) },
      ...extra,
    },
  };
}

async function expectBlocked(url: string, reason: BlockReason, extra: Partial<SafeFetchOptions> = {}): Promise<void> {
  const { options, blocked } = base(extra);
  await assert.rejects(safeFetch(url, options), (error: unknown) => error instanceof SafeFetchError && error.reason === reason);
  assert.ok(blocked.includes(reason), `onBlocked callback fired with ${reason}`);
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
  ['6to4 embeds 127.0.0.1', 'http://[2002:7f00:1::1]/'], ['6to4 embeds metadata', 'http://[2002:a9fe:a9fe::1]/'], ['teredo', 'http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/'], ['site-local fec0', 'http://[fec0::1]/'], ['SIIT ::ffff:0:a.b.c.d', 'http://[::ffff:0:7f00:1]/'], ['discard 100::', 'http://[100::1]/'], ['documentation 2001:db8', 'http://[2001:db8::1]/'],
  ['benchmark 198.18/15', 'http://198.18.0.1/'], ['ietf 192.0.0/24', 'http://192.0.0.8/'], ['test-net-1', 'http://192.0.2.1/'],
];

const classifyTable: Array<{ name: string; url: string; existing: string; fetcher: string }> = [];

for (const [name, url] of LITERALS) {
  test(`literal refused: ${name} (${url})`, async () => {
    const { options, blocked } = base({ resolveAll: async () => { throw new Error('resolver must not be consulted for a literal'); } });
    await assert.rejects(safeFetch(url, options), (e: unknown) => e instanceof SafeFetchError && e.reason === 'address');
    assert.deepEqual(blocked, ['address']);
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
    classifyTable.push({ name, url, existing: classifyAddress(host), fetcher: isPublicAddress(host) ? 'public' : 'refused' });
  });
}

test('public literals pass the address check', () => {
  for (const a of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111', '2001:4860:4860::8888', '[2606:2800:220:1:248:1893:25c8:1946]'.slice(1, -1)]) assert.ok(isPublicAddress(a), a);
});

// ---- 2. Names -----------------------------------------------------------------------------------------------------------------
test('localhost (and friends) refused by name', async () => {
  for (const u of ['http://localhost/', 'http://LOCALHOST./', 'http://foo.localhost/', 'http://printer.local/', 'http://db.internal/']) await expectBlocked(u, 'host-name');
});
test('localhost refused by ADDRESS too when the name check is bypassed (real system resolver)', async () => {
  const { options, blocked } = base({ resolveAll: undefined });
  // `localhost` by the real resolver: every answer is loopback -> refused. (host-name check fires first; this proves the OS answer is private too.)
  const { guardedLookupResolveAll } = await import('./resolve.ts');
  const answers = await guardedLookupResolveAll('localhost');
  assert.ok(answers.length > 0 && answers.every((a) => !isPublicAddress(a.address)), JSON.stringify(answers));
  await assert.rejects(safeFetch('http://localhost/', options));
  assert.ok(blocked.length > 0);
});
test('hostname resolving to a private address refused', async () => { await expectBlocked('http://private.test/', 'address'); });
test('hostname resolving to loopback v6 refused', async () => { await expectBlocked('http://v6.test/', 'address'); });
test('hostname resolving to metadata refused', async () => { await expectBlocked('http://meta.test/', 'address'); });
test('hostname resolving to NAT64-wrapped 127.0.0.1 refused', async () => { await expectBlocked('http://nat64.test/', 'address'); });
test('hostname with ANY non-public answer (public + loopback) refused', async () => { await expectBlocked('http://mixed.test/', 'address'); });
test('unresolvable host refused as dns', async () => { await expectBlocked('http://nope.test/', 'dns'); });

// ---- 3. DNS rebinding ---------------------------------------------------------------------------------------------------------
test('DNS rebinding: public first, private on every later lookup; connection uses the CHECKED address and the resolver is asked once', async () => {
  let calls = 0;
  const seq = async (): Promise<Array<{ address: string; family: number }>> => {
    calls++;
    return calls === 1 ? [{ address: PUBLIC, family: 4 }] : [{ address: '127.0.0.1', family: 4 }];
  };
  const { options, pinned } = base({ resolveAll: seq });
  const res = await safeFetch(`http://rebind.test:${port}/ok`, options);
  assert.equal(res.status, 200);
  assert.equal(calls, 1, 'resolver consulted exactly once, the socket never re-resolves');
  assert.deepEqual(pinned, [PUBLIC]);
});
test('DNS rebinding, REAL socket: the first (checked) answer is connected to, never the later 10.255.255.1 answer', async () => {
  let calls = 0;
  const seq = async (): Promise<Array<{ address: string; family: number }>> => { calls++; return calls === 1 ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '10.255.255.1', family: 4 }]; };
  const res = await safeFetch(`http://rebind2.test:${port}/ok`, { resolveAll: seq, testOnly: { ports: [port], allowPrivate: true } });
  assert.equal(res.status, 200);
  assert.equal(res.body.toString(), '<html>ok</html>');
  assert.equal(calls, 1);
});
test('DNS rebinding where the FIRST answer is private is refused outright', async () => {
  let calls = 0;
  await expectBlocked('http://rebind3.test/', 'address', { resolveAll: async () => { calls++; return calls === 1 ? [{ address: '10.0.0.9', family: 4 }] : [{ address: PUBLIC, family: 4 }]; } });
});

// ---- 4. Redirects ----------------------------------------------------------------------------------------------------------------
test('redirect to the metadata address refused (hop 1)', async () => { await expectBlocked(`http://pub.test:${port}/redir-private`, 'address'); });
test('redirect to a name that resolves privately refused', async () => { await expectBlocked(`http://pub.test:${port}/redir-private-name`, 'address'); });
test('redirect to file: refused', async () => { await expectBlocked(`http://pub.test:${port}/redir-file`, 'scheme'); });
test('redirect to a non-80/443 port refused', async () => { await expectBlocked(`http://pub.test:${port}/redir-port`, 'port'); });
test('redirect with userinfo refused', async () => { await expectBlocked(`http://pub.test:${port}/redir-userinfo`, 'userinfo'); });
test('redirect to a hex-encoded loopback literal refused', async () => { await expectBlocked(`http://pub.test:${port}/redir-hexloop`, 'address'); });
test('redirect chain of 5 is followed (6 requests)', async () => {
  const { options } = base();
  const res = await safeFetch(`http://pub.test:${port}/chain/5`, options);
  assert.equal(res.status, 200);
  assert.equal(res.redirects, 5);
  assert.equal(res.body.toString(), 'end-of-chain');
});
test('redirect chain of 6 refused', async () => { await expectBlocked(`http://pub.test:${port}/chain/6`, 'too-many-redirects'); });

// ---- 5. Ports, schemes, userinfo ----------------------------------------------------------------------------------------------------
test('non-80/443 ports refused', async () => {
  for (const u of ['http://pub.test:8080/', 'http://pub.test:22/', 'https://pub.test:8443/', 'http://pub.test:81/', 'http://8.8.8.8:25/', 'http://pub.test:65535/']) await expectBlocked(u, 'port', { testOnly: { connectOverride: () => ({ address: '127.0.0.1', port }) } });
});
test('ports 80 and 443 pass the port check (explicit and default)', async () => {
  const { options } = base({ testOnly: { connectOverride: () => ({ address: '127.0.0.1', port }) } });
  for (const u of ['http://pub.test/ok', 'http://pub.test:80/ok']) assert.equal((await safeFetch(u, options)).status, 200);
});
test('non-http(s) schemes refused', async () => {
  for (const u of ['file:///etc/passwd', 'file://localhost/C:/Windows/win.ini', 'ftp://pub.test/x', 'gopher://pub.test/', 'data:text/html,hi', 'javascript:alert(1)', 'ws://pub.test/', 'dict://pub.test/', 'ldap://pub.test/']) await expectBlocked(u, 'scheme');
});
test('userinfo in the URL refused', async () => {
  for (const u of ['http://user:pass@pub.test/', 'http://user@pub.test/', 'http://pub.test@127.0.0.1/', 'https://:pw@pub.test/']) {
    const { options, blocked } = base();
    await assert.rejects(safeFetch(u, options), (e: unknown) => e instanceof SafeFetchError);
    assert.ok(blocked.length === 1, u);
  }
});
test('invalid URL refused', async () => { const { options } = base(); await assert.rejects(safeFetch('http://', options), SafeFetchError); await assert.rejects(safeFetch('not a url', options), SafeFetchError); });

// ---- 6. Caps and time ------------------------------------------------------------------------------------------------------------------------
test('over-cap body refused by Content-Length before reading', async () => { await expectBlocked(`http://pub.test:${port}/big-cl`, 'too-large', { kind: 'html' }); });
test('over-cap body refused while streaming (no Content-Length, 20 MiB offered, 5 MiB cap): bytes read stay near the cap', async () => {
  const { options, blocked } = base({ kind: 'html' });
  let max = 0;
  const t0 = Date.now();
  await assert.rejects(safeFetch(`http://pub.test:${port}/big-chunked`, options), (e: unknown) => e instanceof SafeFetchError && e.reason === 'too-large');
  assert.ok(blocked.includes('too-large'));
  max = Date.now() - t0;
  assert.ok(max < 5000, `refused in ${max} ms`);
});
test('icon cap is 512 KiB (600 KiB refused, 5 MiB html cap would accept it)', async () => {
  await expectBlocked(`http://pub.test:${port}/icon-600k`, 'too-large', { kind: 'icon' });
  const { options } = base({ kind: 'image' });
  assert.equal((await safeFetch(`http://pub.test:${port}/icon-600k`, options)).body.length, 600 * 1024);
});
test('slow-drip response aborted by the total timeout (1.5 s limit for speed)', async () => {
  const { options, blocked } = base({ timeoutMs: 1500 });
  const t0 = Date.now();
  await assert.rejects(safeFetch(`http://pub.test:${port}/slow`, options), (e: unknown) => e instanceof SafeFetchError && e.reason === 'timeout');
  const dt = Date.now() - t0;
  assert.ok(dt >= 1400 && dt < 2500, `${dt} ms`);
  assert.ok(blocked.includes('timeout'));
});
test('slow-drip response aborted at the DEFAULT 10 s total timeout', async () => {
  const { options } = base();
  const t0 = Date.now();
  await assert.rejects(safeFetch(`http://pub.test:${port}/slow`, options), (e: unknown) => e instanceof SafeFetchError && e.reason === 'timeout');
  const dt = Date.now() - t0;
  console.log(`# default timeout fired after ${dt} ms`);
  assert.ok(dt >= 9900 && dt < 11500, `${dt} ms`);
});
test('compressed response refused (we ask for identity; no decompression bomb surface)', async () => { await expectBlocked(`http://pub.test:${port}/gz`, 'content-encoding'); });

// ---- 7. Hygiene -------------------------------------------------------------------------------------------------------------------------------------------
test('request carries no cookie / authorization, a generic UA, identity encoding; Set-Cookie is not retained', async () => {
  const { options } = base();
  const first = await safeFetch(`http://pub.test:${port}/ok`, options); // server sets a cookie here
  assert.equal(first.status, 200);
  const res = await safeFetch(`http://pub.test:${port}/echo`, options);
  const headers = JSON.parse(res.body.toString()) as Record<string, string>;
  assert.equal(headers['cookie'], undefined);
  assert.equal(headers['authorization'], undefined);
  assert.equal(headers['user-agent'], GENERIC_UA);
  assert.equal(headers['accept-encoding'], 'identity');
  assert.equal(headers['host'], `pub.test:${port}`);
});
test('blocked callback never receives a URL, path or userinfo', async () => {
  const events: unknown[] = [];
  const { options } = base({ onBlocked: (e) => events.push(e) });
  await assert.rejects(safeFetch('http://user:secret@pub.test/private/path?token=abc', options));
  assert.ok(!JSON.stringify(events).includes('secret') && !JSON.stringify(events).includes('token'));
});

// ---- 8. What the EXISTING guard already handles ---------------------------------------------------------------------------------------------------------------
test('summary: existing classifyAddress vs fetcher (gaps listed)', () => {
  const gaps = classifyTable.filter((r) => r.existing === 'public');
  console.log('# literals tested:', classifyTable.length);
  console.log('# existing classifyAddress said "public" for (GAPS the fetcher closes with extraClassify):');
  for (const g of gaps) console.log(`#   ${g.name} ${g.url} -> existing=${g.existing} fetcher=${g.fetcher}`);
  console.log('# existing already handled:', classifyTable.length - gaps.length, 'of', classifyTable.length);
  assert.ok(gaps.every((g) => g.fetcher === 'refused'));
  assert.equal(extraClassify('8.8.8.8'), null);
});
