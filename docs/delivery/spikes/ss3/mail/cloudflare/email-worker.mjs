// DUDE SaveSphere "save@" Email Worker (dependency-free ES module).
// Bindings: INGEST_URL (plain_text, e.g. https://hub.example.net/api/v1/ingest/mail), INGEST_TOKEN (secret_text, scope ingest:mail),
//           ON_FAILURE (plain_text, optional): "retry" (default, throw -> temporary 4xx) | "forward" (needs FALLBACK_ADDRESS, a verified destination),
//           FALLBACK_ADDRESS (plain_text, optional).
//
// Behaviour (see RESULTS.md, proof 4):
//   2xx from the Hub           -> accepted (the Hub itself drops non-allowlisted senders and still answers 2xx: no backscatter bounces)
//   413 from the Hub           -> message.setReject("Message too large")  (permanent, 5xx; the only intentional reject)
//   any other status / network error / timeout -> throw => Cloudflare answers a temporary 4xx and the sending MTA retries
//                                 (or, when ON_FAILURE=forward, forward to the owner's fallback mailbox)
// Never call setReject for transient failures: it is a permanent 5xx and the sender would get a bounce.

export const MAX_HEADER_BYTES = 256 * 1024;
export const INGEST_TIMEOUT_MS = 25_000;

/** First Authentication-Results field only, and only if its authserv-id is mx.cloudflare.net (Cloudflare docs, "Verify Authentication-Results headers"). */
export function extractCloudflareAuthVerdict(headerBytes) {
  const text = new TextDecoder('latin1').decode(headerBytes);
  const end = text.search(/\r?\n\r?\n/);
  const head = (end < 0 ? text : text.slice(0, end)).replace(/\r?\n[ \t]+/g, ' '); // unfold
  const first = head.split(/\r?\n/).find((l) => /^authentication-results\s*:/i.test(l));
  if (!first) return { available: false, reason: 'missing' };
  const value = first.slice(first.indexOf(':') + 1).trim();
  const authservId = value.split(';')[0].trim().split(/\s+/)[0].toLowerCase();
  if (authservId !== 'mx.cloudflare.net') return { available: false, reason: 'authserv-id-mismatch' };
  const pick = (m) => (value.match(new RegExp(String.raw`(?:^|[;\s])${m}=([a-z]+)`, 'i')) ?? [])[1]?.toLowerCase() ?? 'none';
  return { available: true, spf: pick('spf'), dkim: pick('dkim'), dmarc: pick('dmarc') };
}

export const verdictHeader = (v) => (v.available ? `spf=${v.spf}; dkim=${v.dkim}; dmarc=${v.dmarc}` : `unavailable; reason=${v.reason}`);

async function readHeaderBlock(stream) {
  const reader = stream.getReader();
  const chunks = []; let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value); total += value.length;
      const joined = new Uint8Array(total); let o = 0; for (const c of chunks) { joined.set(c, o); o += c.length; }
      const s = new TextDecoder('latin1').decode(joined);
      if (/\r?\n\r?\n/.test(s) || total >= MAX_HEADER_BYTES) return joined;
    }
  } finally { reader.cancel().catch(() => {}); }
  const out = new Uint8Array(total); let o = 0; for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

export default {
  async email(message, env, _ctx) {
    // tee: one branch is read only up to the end of the header block, the other streams to the Hub (the raw stream is single-use).
    const [forHeaders, forBody] = message.raw.tee();
    const verdict = extractCloudflareAuthVerdict(await readHeaderBlock(forHeaders));
    const fail = async (why) => {
      if ((env.ON_FAILURE ?? 'retry') === 'forward' && env.FALLBACK_ADDRESS) { await message.forward(env.FALLBACK_ADDRESS); return; }
      throw new Error(`ingest failed: ${why}`); // uncaught => temporary 4xx to the sender (docs: "let the error propagate")
    };
    // FixedLengthStream gives workerd a known body length (no chunked upload); plain stream elsewhere (Node tests).
    let body = forBody;
    if (typeof FixedLengthStream === 'function') { const fls = new FixedLengthStream(message.rawSize); forBody.pipeTo(fls.writable).catch(() => {}); body = fls.readable; }
    let res;
    try {
      res = await fetch(env.INGEST_URL, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.INGEST_TOKEN}`,
          'content-type': 'message/rfc822',
          'x-dude-raw-size': String(message.rawSize), // the Hub rejects a body whose byte count differs (truncated stream)
          'x-dude-envelope-from': message.from,
          'x-dude-envelope-to': message.to,
          'x-dude-cf-auth': verdictHeader(verdict),
        },
        body,
        signal: AbortSignal.timeout(INGEST_TIMEOUT_MS),
        duplex: 'half',
      });
    } catch (e) { return fail(String(e?.name ?? e)); }
    if (res.ok) { await res.body?.cancel(); return; }
    await res.body?.cancel();
    if (res.status === 413) { message.setReject('Message too large'); return; }
    return fail(`hub status ${res.status}`);
  },
};
