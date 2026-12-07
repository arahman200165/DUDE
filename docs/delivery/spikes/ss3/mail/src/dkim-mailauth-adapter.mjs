// Recommended production wrapper: mailauth dkimVerify in strict mode + the policy rules proven in test/dkim.test.mjs.
// Normalises to the same shape as src/dkim-verify.mjs so ONE conformance suite can run against either backend.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { dkimVerify } = require('mailauth/lib/dkim/verify');

export async function verifyDkimMailauth(raw, { resolveTxt, now = Date.now(), minRsaBits = 1024 } = {}) {
  const r = await dkimVerify(raw, {
    strict: true, minBitLength: minRsaBits, curTime: new Date(now), maxSignatures: 10,
    resolver: async (name, rr) => { if (rr !== 'TXT') throw Object.assign(new Error('only TXT'), { code: 'ENODATA' }); return (await resolveTxt(name)).map((s) => [s]); },
  });
  const results = r.results.map((x) => {
    const st = x.status ?? {};
    let result = st.result, reason = st.comment ?? '';
    // l= with an unsigned tail is NEVER a plain pass (RFC 6376 section 8.2): mailauth reports pass + status.underSized
    if (result === 'pass' && st.underSized > 0) { result = 'policy'; reason = 'body-length-limit-unsigned-tail'; }
    if (result === 'pass' && !reason) reason = 'ok';
    return { result, reason, d: x.signingDomain ?? null, s: x.selector ?? null, a: x.algo ?? null, aligned: st.aligned || false, flags: st.underSized > 0 ? ['body-length-limited'] : [], warnings: st.warnings ?? [] };
  });
  const best = results.find((x) => x.result === 'pass' && x.aligned) ?? results.find((x) => x.result === 'pass') ?? results[0];
  return { headerFromDomain: r.headerFrom?.[0]?.split('@').pop() ?? null, results, summary: best ? { result: best.result, aligned: best.result === 'pass' ? best.aligned : false, d: best.d, reason: best.reason } : { result: 'none', aligned: false } };
}
