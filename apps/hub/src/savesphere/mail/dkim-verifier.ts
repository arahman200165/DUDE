import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { Resolver } from 'node:dns/promises';
import path from 'node:path';
import { domainToASCII } from 'node:url';
import { WorkerJobError } from '../../workers/worker-pool.js';
import type { WorkerRunner } from '../../workers/worker-pool.js';
import { DKIM_WORKER_KIND } from './dkim-worker.js';
import type { DkimKeyAnswer } from './dkim-worker.js';
import { DKIM_MAX_SIGNATURES, summariseDkim } from './dkim-verify.js';
import type { DkimSignatureVerdict } from './dkim-verify.js';
import type { DkimVerdict, DkimVerifier } from './mail-auth.js';
import { createMailSlots } from './mail-slots.js';
import type { MailSlots } from './mail-slots.js';
import { MAIL_INPUT_MAX_BYTES, MAIL_PARSE_TIMEOUT_MS, MAIL_WORKER_CONCURRENCY, MAIL_WORKER_MEMORY_MB } from './mail-types.js';

/**
 * The Hub side of DKIM verification (32-SS3, Milestone 906 part A, PD-192): `createDkimVerifier` is the production `DkimVerifier` of the mail ingest service.
 *
 * 1. **Key names.** The Hub reads the `d=` and `s=` tags of the first 10 DKIM-Signature fields of the HEADER block (a few kilobytes; no body, no verification) and builds the key names
 *    `<selector>._domainkey.<domain>`. A message with no signature is `none` at once: no DNS and no child process.
 * 2. **Key lookup, in the Hub, with an injectable resolver** (`DkimTxtResolver`; production is the system resolver through `node:dns/promises` with a short timeout, specs a fake map): at most
 *    10 names, in parallel, each with its own wall-clock bound. "No such record" and "a failure that may pass" are kept apart, because the second is a `temperror`.
 * 3. **Verification, in a child process of the worker pool** (kind `mail.dkim`, `mail-worker` slots shared with the parser, `MAIL_PARSE_TIMEOUT_MS` (15 s) wall clock, the heap ceiling of
 *    `MAIL_WORKER_MEMORY_MB`): the message goes in an input file, the answers of step 2 in the payload, and `mailauth` (strict) runs with NO network.
 *
 * Outcomes are values and it never throws. A property of the message (the child ran out of memory or time) is `fail`; a failure of the Hub's own process or of DNS is `temperror`, which the
 * ingest service turns into a retry when nothing else authenticated the sender.
 */
export type DkimTxtResolver = (name: string) => Promise<readonly string[]>;

export interface DkimVerifierOptions {
  /** The worker pool (production: the queue's pool; specs: a pool that spawns a test bundle). */
  workers: WorkerRunner;
  /** A directory the verifier may create private per-run directories in. */
  workDir: string;
  /** Default: the system resolver (`systemTxtResolver`). Specs pass a fake: no spec makes a real DNS query. */
  resolveTxt?: DkimTxtResolver;
  /** Share ONE `createMailSlots` with `createMailParser`. Default: its own, `MAIL_WORKER_CONCURRENCY` wide. */
  slots?: MailSlots;
  timeoutMs?: number;
  memoryLimitMb?: number;
  /** The wall-clock bound of one key lookup (default 3 s). */
  lookupTimeoutMs?: number;
  /** The worker kind to run (default `mail.dkim`); specs substitute a misbehaving one. */
  kind?: string;
  inputMaxBytes?: number;
  /** The clock for `x=` expiry (specs). */
  now?: () => number;
}

/** How long one key lookup may take before the Hub counts it a transient DNS failure. */
export const DKIM_LOOKUP_TIMEOUT_MS = 3000;

/**
 * The system resolver for key records: `node:dns/promises` with a 2 s timeout and two tries (the lookup bound above still applies). The Hub has no other TXT resolver (`net/safe-fetch` only
 * resolves addresses, and a TXT query carries no connection to guard). A record's chunks are joined, as RFC 6376 section 3.6.2.2 says.
 */
export const systemTxtResolver: DkimTxtResolver = (() => {
  let resolver: Resolver | undefined;
  return async (name) => {
    resolver ??= new Resolver({ timeout: 2000, tries: 2 });
    return (await resolver.resolveTxt(name)).map((chunks) => chunks.join(''));
  };
})();

const NAME_PATTERN = /^[a-z0-9_]([a-z0-9_-]{0,62})(\.[a-z0-9_]([a-z0-9_-]{0,62}))*$/;

/**
 * The key names of the first `DKIM_MAX_SIGNATURES` DKIM-Signature fields in the header block of `raw`, lower case and without duplicates. Only well-formed ASCII DNS names are returned (a
 * malformed `d=` or `s=` gets no lookup; its signature is then a `permerror`). This reads two tags and decides nothing about the signature.
 */
export function dkimKeyNames(raw: Uint8Array): string[] {
  const end = headerEnd(raw);
  const header = Buffer.from(raw.buffer, raw.byteOffset, end).toString('latin1').replace(/\r?\n[ \t]+/g, ' ');
  const names: string[] = [];
  let seen = 0;
  for (const line of header.split(/\r?\n/)) {
    if (!/^dkim-signature[ \t]*:/i.test(line)) continue;
    seen += 1;
    if (seen > DKIM_MAX_SIGNATURES) break;
    const tags = new Map<string, string>();
    for (const part of line.slice(line.indexOf(':') + 1).split(';')) {
      const eq = part.indexOf('=');
      if (eq > 0) { const tag = part.slice(0, eq).trim(); if (!tags.has(tag)) tags.set(tag, part.slice(eq + 1).replace(/\s+/g, '')); }
    }
    const selector = (tags.get('s') ?? '').toLowerCase();
    const written = (tags.get('d') ?? '').toLowerCase().replace(/\.$/, '');
    // `domainToASCII` reads its input as a URL host (it would cut `a/b` at the slash), so it only runs for a name that has non-ASCII characters in it.
    const domain = [...written].every((char) => char.charCodeAt(0) < 128) ? written : domainToASCII(written);
    const name = `${selector}._domainkey.${domain}`;
    if (selector !== '' && domain !== '' && name.length <= 253 && NAME_PATTERN.test(name) && !names.includes(name)) names.push(name);
  }
  return names;
}

/** The byte length of the header block (up to the first blank line), at most 1 MiB. */
function headerEnd(raw: Uint8Array): number {
  const limit = Math.min(raw.byteLength, 1024 * 1024);
  for (let i = 0; i + 1 < limit; i += 1) {
    if (raw[i] === 0x0a && raw[i + 1] === 0x0a) return i + 1;
    if (raw[i] === 0x0a && raw[i + 1] === 0x0d && raw[i + 2] === 0x0a) return i + 1;
    if (i === 0 && raw[0] === 0x0a) return 0;
  }
  return limit;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const RESULT_NAMES: ReadonlySet<unknown> = new Set(['pass', 'fail', 'neutral', 'policy', 'temperror', 'permerror']);

function readSignatures(value: unknown): DkimSignatureVerdict[] | undefined {
  if (!Array.isArray(value) || value.length > DKIM_MAX_SIGNATURES + 1) return undefined;
  const out: DkimSignatureVerdict[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || !RESULT_NAMES.has(entry['result']) || typeof entry['aligned'] !== 'boolean') return undefined;
    out.push({
      domain: typeof entry['domain'] === 'string' ? entry['domain'] : null, selector: typeof entry['selector'] === 'string' ? entry['selector'] : null,
      result: entry['result'] as DkimSignatureVerdict['result'], aligned: entry['aligned'], reason: typeof entry['reason'] === 'string' ? entry['reason'] : '',
    });
  }
  return out;
}

export function createDkimVerifier(options: DkimVerifierOptions): DkimVerifier {
  const resolveTxt = options.resolveTxt ?? systemTxtResolver;
  const slots = options.slots ?? createMailSlots(MAIL_WORKER_CONCURRENCY);
  const timeoutMs = options.timeoutMs ?? MAIL_PARSE_TIMEOUT_MS;
  const memoryLimitMb = options.memoryLimitMb ?? MAIL_WORKER_MEMORY_MB;
  const lookupTimeoutMs = options.lookupTimeoutMs ?? DKIM_LOOKUP_TIMEOUT_MS;
  const kind = options.kind ?? DKIM_WORKER_KIND;
  const inputMax = options.inputMaxBytes ?? MAIL_INPUT_MAX_BYTES;
  const now = options.now ?? Date.now;
  let counter = 0;

  async function lookup(name: string): Promise<DkimKeyAnswer> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const records = await Promise.race([
        resolveTxt(name),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' })), lookupTimeoutMs); }),
      ]);
      return { records: [...records] };
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      return { error: code === 'ENOTFOUND' || code === 'ENODATA' ? 'absent' : 'temporary' };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async function runOne(raw: Uint8Array, keys: Record<string, DkimKeyAnswer>): Promise<DkimVerdict> {
    await mkdir(options.workDir, { recursive: true });
    const dir = await mkdtemp(path.join(options.workDir, 'd-'));
    counter += 1;
    try {
      const inputPath = path.join(dir, 'message.eml');
      await writeFile(inputPath, raw);
      let data: Record<string, unknown> | undefined;
      try {
        const result = await options.workers.run({ jobId: `dkim-${process.pid}-${counter}`, kind, attempt: 1, timeoutMs, memoryLimitMb, payload: { inputPath, keys, now: now() } });
        data = isRecord(result.data) ? result.data : undefined;
      } catch (error) {
        // Running out of time or memory is a property of the message (a retry would repeat it): it is not verified, so it does not authenticate.
        if (error instanceof WorkerJobError && (error.code === 'timeout' || error.code === 'oom')) return { status: 'fail' };
        return { status: 'temperror' };
      }
      if (data?.['outcome'] === 'too-large') return { status: 'fail' };
      const signatures = data?.['outcome'] === 'ok' ? readSignatures(data['signatures']) : undefined;
      return signatures === undefined ? { status: 'temperror' } : summariseDkim(signatures);
    } catch {
      return { status: 'temperror' };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  return {
    async verify(raw) {
      try {
        if (raw.byteLength > inputMax) return { status: 'fail' };
        const names = dkimKeyNames(raw);
        if (names.length === 0) return { status: 'none' };
        const answers = await Promise.all(names.map(async (name) => [name, await lookup(name)] as const));
        // Every key lookup failed in a way that may pass: nothing can be verified now, so do not start a child process for it.
        if (answers.every(([, answer]) => 'error' in answer && answer.error === 'temporary')) return { status: 'temperror' };
        const keys: Record<string, DkimKeyAnswer> = {};
        for (const [name, answer] of answers) keys[name] = answer;
        await slots.acquire();
        try {
          return await runOne(raw, keys);
        } finally {
          slots.release();
        }
      } catch {
        return { status: 'temperror' };
      }
    },
  };
}
