/**
 * The DUDE-DevTools SaveSphere `save@` Cloudflare Email Worker (32-SS3, Milestone 906, PD-192).
 *
 * One dependency-free ES module. `scripts/generate-email-worker.mjs` strips the types and embeds the result as a string
 * (`apps/hub/src/savesphere/mail/email-worker-source.generated.ts`); the Hub uploads that string through the Cloudflare API
 * (no wrangler). Only `export default` survives into the uploaded module: every other export exists for the specs and loses its `export`.
 *
 * Bindings (set by the Hub's deploy action): `HUB_URL` (plain text, the Hub's public https origin), `INGEST_TOKEN` (secret, a `dit_` token
 * holding `ingest:mail` only); optional `ON_FAILURE` = `forward` with `FORWARD_TO` (a verified Email Routing destination address).
 *
 * Behaviour:
 * - The Hub answers 2xx for everything it accepts OR drops (no backscatter): the Worker is done.
 * - Every TRANSIENT failure THROWS (a network error, a timeout, 5xx, 401, 403, 429, any other non-2xx): Cloudflare then answers the sender
 *   with a temporary 4xx and the sender retries by its own policy. With `ON_FAILURE=forward` the message is forwarded to `FORWARD_TO` instead
 *   (a failing forward throws too).
 * - `message.setReject` (a permanent 5xx) is called ONLY for a message over 25 MiB (a Hub 413, or the same size seen here first).
 * - Cloudflare prepends an `Authentication-Results` field before it calls the Worker. Only the FIRST such field counts, and only when its
 *   authserv-id is `mx.cloudflare.net`; the Worker reports its own closed verdict in `x-dude-cf-auth` (`dmarc=pass|fail|none|unavailable`).
 *   `message.headers` is never used for this (it joins repeated fields), only the raw bytes.
 */

export const MAX_MESSAGE_BYTES = 25 * 1024 * 1024;
export const HUB_TIMEOUT_MS = 20_000;
export const INGEST_PATH = '/api/v1/ingest/mail';
export const CF_AUTHSERV_ID = 'mx.cloudflare.net';
/** The closed set of verdicts the Hub's contract accepts (`MAIL_CF_AUTH_VERDICTS`). */
export type CfAuthVerdict = 'dmarc=pass' | 'dmarc=fail' | 'dmarc=none' | 'unavailable';

/** What the Worker needs of Cloudflare's `ForwardableEmailMessage` (the runtime's own types are not a dependency). */
export interface EmailMessage {
  readonly from: string;
  readonly to: string;
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize: number;
  setReject(reason: string): void;
  forward(rcptTo: string, headers?: Headers): Promise<void>;
}

export interface EmailEnv {
  HUB_URL: string;
  INGEST_TOKEN: string;
  ON_FAILURE?: string;
  FORWARD_TO?: string;
}

/** The header block of a raw message (up to the first empty line), decoded one byte per character. */
function headerBlock(raw: Uint8Array): string {
  const limit = Math.min(raw.length, 256 * 1024);
  let end = limit;
  for (let i = 0; i + 1 < limit; i += 1) {
    if (raw[i] === 0x0a && (raw[i + 1] === 0x0a || (raw[i + 1] === 0x0d && raw[i + 2] === 0x0a))) { end = i; break; }
  }
  let text = '';
  for (let i = 0; i < end; i += 1) text += String.fromCharCode(raw[i] as number);
  return text;
}

/** Removes RFC 5322 comments (nested) and quoted strings, so a `;` or `dmarc=` inside one is never read as a result. */
function stripCommentsAndQuotes(value: string): string {
  let out = '';
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charAt(i);
    if (quoted) { if (c === '\\') i += 1; else if (c === '"') quoted = false; continue; }
    if (depth > 0) { if (c === '\\') i += 1; else if (c === '(') depth += 1; else if (c === ')') depth -= 1; continue; }
    if (c === '"') { quoted = true; continue; }
    if (c === '(') { depth = 1; continue; }
    out += c;
  }
  return out;
}

/**
 * Cloudflare's DMARC verdict from the raw message bytes: the FIRST `Authentication-Results` field only, and only when its authserv-id is
 * `mx.cloudflare.net` (a later field, a forged field or another id is never searched). Anything that is not a plain `dmarc=pass|fail|none`
 * result, a missing result, or two results that disagree, is `unavailable`. Only `dmarc=pass` ever authenticates a sender at the Hub.
 */
export function cloudflareAuthVerdict(raw: Uint8Array): CfAuthVerdict {
  const unfolded = headerBlock(raw).replace(/\r?\n[ \t]+/g, ' ');
  let first: string | undefined;
  for (const line of unfolded.split(/\r?\n/)) {
    const match = /^authentication-results[ \t]*:([^\r\n]*)/i.exec(line);
    if (match) { first = match[1] ?? ''; break; }
  }
  if (first === undefined) return 'unavailable';
  const parts = stripCommentsAndQuotes(first).split(';');
  const authservId = (parts[0] ?? '').trim().split(/\s+/)[0]?.toLowerCase();
  if (authservId !== CF_AUTHSERV_ID) return 'unavailable';
  const results = new Set<string>();
  for (const part of parts.slice(1)) {
    const result = /^\s*dmarc\s*=\s*([a-z]+)/i.exec(part)?.[1]?.toLowerCase();
    if (result !== undefined) results.add(result);
  }
  if (results.size !== 1) return 'unavailable';
  const [only] = [...results];
  return only === 'pass' || only === 'fail' || only === 'none' ? `dmarc=${only}` : 'unavailable';
}

/** An envelope address as a header value: printable ASCII only, one line, at most 998 characters (or `null` when nothing is left). */
export function headerSafe(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/[^\x20-\x7e]/g, '').trim().slice(0, 998);
  return clean.length === 0 ? null : clean;
}

/** Reads the stream to bytes, stopping as soon as it passes `max` (then `null`). */
export async function readCapped(stream: ReadableStream<Uint8Array>, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel().catch(() => undefined); return null; }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

/** A transient failure: it is thrown so that Cloudflare answers the sender with a temporary 4xx (or forwards, in `forward` mode). */
class HubUnavailable extends Error {}

type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

export async function handleEmail(message: EmailMessage, env: EmailEnv, fetcher: FetchFn): Promise<void> {
  const raw = await readCapped(message.raw, MAX_MESSAGE_BYTES);
  // Over 25 MiB can never succeed: a permanent rejection, like a Hub 413.
  if (raw === null) { message.setReject('Message too large'); return; }

  const headers: Record<string, string> = {
    authorization: `Bearer ${env.INGEST_TOKEN}`,
    'content-type': 'message/rfc822',
    'x-dude-raw-size': String(raw.byteLength),
    'x-dude-cf-auth': cloudflareAuthVerdict(raw),
  };
  const from = headerSafe(message.from);
  const to = headerSafe(message.to);
  if (from !== null) headers['x-dude-envelope-from'] = from;
  if (to !== null) headers['x-dude-envelope-to'] = to;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HUB_TIMEOUT_MS);
  try {
    let status: number;
    try {
      const response = await fetcher(`${env.HUB_URL.replace(/\/+$/, '')}${INGEST_PATH}`, { method: 'POST', headers, body: raw, redirect: 'manual', signal: controller.signal });
      status = response.status;
      await response.body?.cancel().catch(() => undefined);
    } catch {
      throw new HubUnavailable('The Hub did not answer.');
    }
    if (status >= 200 && status < 300) return;
    if (status === 413) { message.setReject('Message too large'); return; }
    throw new HubUnavailable(`The Hub answered ${status}.`);
  } catch (error) {
    if (!(error instanceof HubUnavailable)) throw error;
    // The optional fallback: hand the message to the owner's own mailbox rather than make the sender wait. A failing forward throws as well.
    if (env.ON_FAILURE === 'forward' && typeof env.FORWARD_TO === 'string' && env.FORWARD_TO.length > 0) { await message.forward(env.FORWARD_TO); return; }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export default {
  async email(message: EmailMessage, env: EmailEnv, _ctx: unknown): Promise<void> {
    await handleEmail(message, env, (input, init) => fetch(input, init));
  },
};
