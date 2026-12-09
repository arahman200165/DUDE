# SS3 spike: mail and Microsoft proofs (PD-181 go/no-go, mail block)

Date: 2026-12-07. Platform: Windows 11, Node 24.21.0, npm 11.19.0. Everything lives in this folder; nothing outside it was changed, nothing was committed, no credentials were used or obtained.

Legend: **verified by running** = executed here, output in `evidence/` or reproducible with `npm test` (87 tests, all green); **documented only** = taken from official docs, quoted with URL; **BLOCKED-NEEDS-OWNER** = needs a live Cloudflare, Microsoft or real-mail account.

Reproduce: `cd docs/delivery/spikes/ss3/mail && npm install --no-audit --no-fund && node src/gen-fixtures.mjs && npm test`.

---

## 0. Go / no-go block

| PD-181 proof | Verdict | Basis |
| --- | --- | --- |
| Cloudflare Worker deploys via API and makes the sender retry (or a fallback is recorded) | **PARTIAL, BLOCKED-NEEDS-OWNER for the live half. Lean GO.** | Worker source, REST deploy script (`--dry-run`) and request builders: verified by running. Temporary-failure behaviour: **documented only**, and the docs settle it (an error that propagates out of `email()` gives the sender a temporary `4xx`; `setReject` is a permanent `5xx`). No live deploy and no live retry observation (no Cloudflare token). The PD-192 fallback mailbox is kept as an optional `ON_FAILURE=forward` mode, not a requirement. |
| `postal-mime` and DKIM verification work in the Hub worker | **PASS (verified by running)** | `postal-mime` 4.2.1 inside a `worker_threads` Worker with `resourceLimits` parses every fixture class including a 25 MiB message; every MIME bomb is rejected by built-in limits in under 200 ms; a CPU-spin worker is killed by the parent's wall-clock timeout; heap exhaustion is contained. DKIM (RSA-SHA256 and Ed25519-SHA256, simple and relaxed) verified with an injected resolver, run together with the parse inside one worker on a 25 MiB signed message (DKIM 144 ms, parse 283 ms). Caveat: only synthetic mail; never run against real Gmail, Outlook or Cloudflare-forwarded messages (owner list item 5). |
| Graph reads the Teams self-chat and OneNote on a personal **and** a work account | **FAIL as written for the personal half (documented); BLOCKED-NEEDS-OWNER for the rest** | Microsoft's reference says the Teams chat APIs are "Not supported" for delegated **personal** Microsoft accounts, so a personal-account Teams self-chat cannot pass. Work-account self-chat via `48:notes` is anecdotal (2022 Q&A, "Notes is not flighted" errors) and unproven. OneNote (`Notes.Read`) is documented as supported for personal and work accounts. No live Graph call was possible. |

### Recommended libraries (pins observed on 2026-12-07)

| Need | Choice | Why |
| --- | --- | --- |
| MIME parse | `postal-mime` **4.2.1** (MIT-0, 0 dependencies, 1.6 MB installed, 93 KB bundled) | Built-in `maxNestingDepth`, `maxHeadersSize`, `maxPartCount`, `maxRfc822NestingDepth`, `maxForwardedAddresses`; decoded ISO-8859-1, Shift_JIS, windows-1256 and RFC 2047 correctly. |
| DKIM | `mailauth` **8.2.0** (MIT), imported as `mailauth/lib/dkim/verify` only, always `strict: true`, behind the thin wrapper `src/dkim-mailauth-adapter.mjs` | See section 3: ONE approach. Security-critical logic from the same maintainer as `postal-mime` and `imapflow`. The 22-case suite is portable, so the hand-rolled `src/dkim-verify.mjs` (0 dependencies, 177 lines) stays as the documented fallback and test oracle. |
| HTML sanitize | `dompurify` **3.5.1** over `jsdom` **31.0.1** | `linkedom` 0.18.15 cannot host DOMPurify (section 2). The repo root already pins `dompurify ^3.4.17` and `jsdom ^30.1.1`; the Hub workspace must add both as runtime dependencies. |
| Graph | No SDK. Own ~210-line typed client `src/graph-client.ts` | 429/Retry-After, paging with same-origin guard, delta, OneNote helpers; 17 tests against a local fake server. OAuth (auth code + PKCE) is not prototyped here and `@azure/msal-node` was not evaluated. |
| Thread grouping | Own pure function `src/thread-group.mjs` (46 lines) | Union-find over Message-ID, In-Reply-To, References. |

### Plan changes forced by the findings

1. **PD-192 / PD-197 item 5 (Teams): personal Microsoft accounts have no Teams chat API.** The self-chat channel is **work or school accounts only**. PD-192 must say so. For a personal account the Teams path is the personal data export file only (PD-197 item 5), not Graph.
2. **PD-192 `save@` retry sentence:** replace "The spike confirms whether a thrown error gives a temporary SMTP failure" with the documented rule: the Worker throws on every transient failure (Hub 5xx, network error, timeout, 401/403/429) and calls `setReject` only for 413. Keep the owner fallback mailbox as optional (`ON_FAILURE=forward`, needs a verified destination address). A live confirmation stays owed (section 4).
3. **PD-192 ingest contract:** `POST /api/v1/ingest/mail` takes the raw `message/rfc822` body plus headers `x-dude-envelope-from`, `x-dude-envelope-to`, `x-dude-raw-size` (byte-count integrity) and `x-dude-cf-auth` (the Worker's own verdict). The Hub never reads `Authentication-Results` out of the raw message. Authenticated sender = Hub DKIM aligned pass **or** Worker-reported `dmarc=pass`; the allowlist applies to the From address only after that.
4. **PD-192 DKIM wording:** an `l=` signature with an unsigned tail is never a plain pass (RFC 6376 section 8.2); the Hub records `policy`.
5. **PD-190 DOM choice:** the plan prefers the smaller of `linkedom` and `jsdom`; for DOMPurify that preference cannot be honoured (linkedom fails). If Readability also runs on `linkedom`, the Hub would ship two DOM libraries; recommend one `jsdom` for both. Also note DOMPurify **fails open** (returns its input unchanged) when the DOM is unsupported, so the Hub wrapper must assert `DOMPurify.isSupported` at start (done in `src/sanitize-mail-html.mjs`).
6. **PD-197 item 3 (OneNote import): rate budget.** OneNote allows 120 requests/minute and 400/hour per app per user, 5 concurrent, and its 429s carry no `Retry-After`. Every page plus every image is a request, so about 1,000 pages with 2 resources each is roughly 7.5 hours. The importer must pace itself, back off without `Retry-After`, and resume; "unfetched pages are reported" is the right behaviour. Ink: `includeinkML=true` is community-documented only.
7. **Memory sizing for the mail worker:** a 25 MiB message costs about 120-145 MB RSS to parse and DKIM adds about +170 MB (measured, main-thread bench). `resourceLimits.maxOldGenerationSizeMb` does **not** bound `ArrayBuffer`/attachment bytes (proof 1). Cap mail-worker concurrency at 1-2 and enforce the wall-clock timeout in the parent.
8. **Employer-tenant Graph connections** probably need either admin consent or a per-tenant app registration (section 5d). The connection record should carry its own `client_id` and authority rather than one global Microsoft client.

### BLOCKED-NEEDS-OWNER list (details in sections 4 and 5)

1. Cloudflare: a domain on Cloudflare with Email Routing enabled once in the dashboard, the account ID, and a scoped API token (permission groups in section 4).
2. A public HTTPS endpoint that answers `POST /api/v1/ingest/mail` (the Hub route does not exist yet; use `src/ingest-stub.mjs` behind a Cloudflare Tunnel).
3. Run the 10-minute live retry test (section 4) and send two real mails (one accepted, one during a simulated outage) and record the sender-visible outcome.
4. Microsoft: one personal and one work or school account to sign in with, plus the Azure app registration of section 5 (or only a Graph Explorer token for the 5-minute tier-1 check).
5. Send 5-10 real mails (Gmail with and without attachments, an Outlook.com mail, a mail forwarded through Cloudflare) to `save@` and confirm DKIM verifies; synthetic messages only prove the algorithm.

---

## 1. postal-mime in a memory-limited worker — **PASS (verified by running)**

Code: `src/gen-fixtures.mjs` (fixture generator, no real mail), `src/parse-in-worker.mjs` (parent: `resourceLimits`, wall-clock timeout, RSS sampling every 10 ms), `src/mail-parse-worker.mjs`, `src/run-parse-proof.mjs`, `src/run-under-limit-stress.mjs`, tests in `test/mail-parse.test.mjs`. Worker limits used: `maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 4`; timeout 10-15 s. Full table: `evidence/proof1-parse-in-worker.txt`.

| Fixture | Bytes | Outcome | Wall ms | Peak RSS delta MB |
| --- | ---: | --- | ---: | ---: |
| plain text | 313 | ok | ~40-75 | 0-2 |
| multipart/alternative HTML (quoted-printable) | 417 | ok | ~40-80 | 13-16 |
| inline CID image + PDF attachment | 847 | ok: PNG `related`, Content-ID `<logo@example.org>`, PDF `report.pdf` | ~40-80 | 0 |
| ISO-8859-1 (body + `=?ISO-8859-1?Q?` subject) | 241 | ok: "Café résumé", "Café" | ~40 | 0-2 |
| Shift_JIS | 247 | ok: "こんにちは" | ~40 | 0-3 |
| windows-1256 | 243 | ok: "مرحبا" | ~40 | 0-4 |
| RFC 2047 headers (UTF-8 B/Q, mixed charsets) | 314 | ok: "Jürgen Müller", "Zoë Example", subject decoded | ~40 | 0-1 |
| nested `message/rfc822` | 520 | ok: one attachment `forward.eml`, 166 bytes | ~40 | 0-1 |
| truncated MIME (cut at 85%) | 354 | ok, partial content salvaged, no throw | ~40 | 0-1 |
| malformed MIME (bad boundary, NULs, broken From) | 255 | ok, no throw | ~40 | 0-3 |
| **25 MiB** (Email Routing maximum), 19 MB attachment | 26,214,388 | ok | 310-1,290 (machine load varied) | 120-145 |
| bomb: 5,000 nested multiparts | 297,934 | rejected `EMAXNESTINGDEPTH` | ~50 | 0 |
| bomb: 100,000 headers | 1,288,990 | rejected `EMAXHEADERSIZE` | ~70 | 0 |
| bomb: one 20 MiB header line | 20,971,529 | rejected `EMAXHEADERSIZE` | ~90 | 19-22 |
| bomb: 100,000 sibling parts | 3,600,097 | rejected `EMAXPARTCOUNT` | 150-430 | 38-48 |
| bomb: 2,000 nested `message/rfc822` | 95,014 | ok (depth 10 inlined, deeper ones become attachments) | ~70 | 1-2 |

Inputs just **under** the default limits (so the limits do not help), `evidence/proof1-under-limit.txt`: 30,000 headers 150-380 ms; 9,990 parts 410-520 ms, 36 MB RSS; 250 nested multiparts 77 ms; 400-deep rfc822 chain 100 ms. No quadratic blow-up found in the shapes tried.

Isolation proofs (the parent survived each):
- Synthetic CPU-spin in the worker: parent `setTimeout` + `worker.terminate()` returned `timeout` after 1,004 ms.
- Synthetic JS-heap exhaustion under a 64 MB cap: `ERR_WORKER_OUT_OF_MEMORY` after 210-650 ms, parent RSS stayed ~107-116 MB.
- **Finding:** parsing the 25 MiB message succeeds even under a 48 MB old-generation cap and reports only 7.5 MB JS heap, because attachment bytes are off-heap `ArrayBuffer`s. `resourceLimits` therefore bounds the JS heap, not buffer memory. The real memory guard for the mail worker is the 25 MiB input cap plus concurrency 1-2 plus the timeout.
- No input that the library's limits missed was found, so the timeout is only exercised by the synthetic spin. It remains the mandatory backstop.

**Thread grouping** (`src/thread-group.mjs`, `test/thread-group.test.mjs`, 6 tests): union-find over Message-ID, In-Reply-To and References, so a reply that has only In-Reply-To (Gmail-style, missing References) still joins; arrival order does not matter; a message with no ids at all may join by normalized subject within 14 days and is flagged `heuristic`; two threads bridged by one message that references both merge. Synthetic 5-message thread with a missing-References reply groups into one thread; an unrelated message stays separate.

**Recommendation:** use `postal-mime` 4.2.1 with defaults, in the mail worker, one message per job, wall-clock timeout 15 s, concurrency 1-2, plus an explicit 25 MiB input cap before the worker starts. Store the raw `.eml` as the original; parse failures (`EMAX*`) become an audited drop plus an owner-visible "unparseable mail" record, never a retry (a retried bomb is still a bomb).

---

## 2. HTML mail sanitization — **PASS (verified by running), with one library FAIL**

Code: `src/sanitize-mail-html.mjs`, `test/sanitize.test.mjs` (11 tests, 29 XSS fixtures incl. mXSS and a re-sanitise idempotence check).

- **`linkedom` 0.18.15: FAIL as a DOMPurify host.** `DOMPurify(window).isSupported` is `undefined`, and DOMPurify then **returns the input unchanged** (`<script>` and `onerror` survive). Shimming `document.implementation.createHTMLDocument` and `NodeFilter` still fails with `this.createTreeWalker is not a function`. Recorded, not worked around.
- **`jsdom` 31.0.1: PASS.** Sanitised output contract, all asserted by tests:
  - Removed: `script`, `style`, `iframe`, `form`, `object`, `embed`, `meta` (including `http-equiv=refresh`), `link`, `base`, `svg`, `math`, `video`, `audio`, `input`, `button`, `template`, `noscript`; every `on*` handler; inline `style`, `class`, `id`, `name`, `srcset`, `background`.
  - Links: `href` survives only for `http:`, `https:`, `mailto:`, `tel:`; `javascript:`, `vbscript:`, `data:`, `file:` and protocol-relative `//` lose their href, including case, entity (`&#106;avascript:`), tab and NUL obfuscation. Surviving links get `rel="noopener noreferrer nofollow" target="_blank"`.
  - Images: remote `http(s)://` and `//` sources become `data-remote-src` + `data-blocked="remote-image"` + `alt="[remote image blocked]"` with **no `src`** (nothing loads); `cid:` sources become `data-attachment-ref` (mapped through a caller-supplied `cid -> attachment id` table, else `cid:<id>`); images with width or height <= 1 are removed and counted as tracking pixels; only `data:image/(png|jpeg|gif|webp);base64` up to 256 KiB survives as an image `src`; `data:image/svg+xml` and `data:text/html` are dropped.
  - The function also returns a report (`removedTrackingPixels`, `remoteImages`, `cidRefs`, `strippedLinks`, `dataImages`) so the Hub can offer a per-message "load remote images" action that fetches through the SSRF-safe fetcher (PD-190), never from the reader's browser.
- **Gotcha found and fixed:** setting a custom `ALLOWED_URI_REGEXP` makes DOMPurify test non-URI attributes (`width`, `height`, `colspan`, `align`) against it and silently strip them. The shipped config keeps the default regexp and does the URL policy in the `afterSanitizeAttributes` hook; a regression test guards `colspan`/`align`.
- Not covered: CSS-driven layout is lost by design (styles are dropped; the rich-text schema would drop them anyway); tracking via an unsized remote image is neutralised because all remote images are blocked.

**Recommendation:** `dompurify` + `jsdom`, one shared DOM for Readability and mail, wrapper asserts `isSupported`, sanitise in the worker pool, store sanitised HTML only (raw `.eml` is the original). Add `jsdom` and `dompurify` to the Hub workspace dependencies.

---

## 3. DKIM verification in the Hub — **PASS (verified by running); ONE approach recommended**

### Options compared

| | `mailauth` 8.2.0 | `dkim` 0.8.0 | `dkim-verifier` 0.0.11 | hand-rolled (`src/dkim-verify.mjs`) |
| --- | --- | --- | --- | --- |
| License | MIT | MIT | Apache-2.0 | n/a |
| Install (standalone) | 39 packages, 19 MB (own code 1.9 MB unpacked, 10 direct deps: joi, tldts, undici, libmime, commander, ipaddr.js, nodemailer, punycode.js, @postalsys/vmc, fast-xml-parser) | 3 packages, 100 KB | 1 package, 97 KB | 0 packages |
| Bundled (esbuild, `mailauth/lib/dkim/verify` only) | 1.07 MB minified | not built | not built | 6.6 KB |
| Maintenance | published 2026-11-30, active, same maintainer as `postal-mime`/`imapflow` | last publish 2022-10-15 | 0.0.x, single author, 2025-05-25 | ours |
| Node 24 / Windows | ran here on 24.21.0 / Windows 11; engines `>=20.18.1` | not run | not run | ran |
| Algorithms | rsa-sha256, ed25519-sha256, rsa-sha1 (policy), custom `resolver`, `curTime`, `strict`, `maxSignatures`, `minBitLength` | RSA | not evaluated | rsa-sha256, ed25519-sha256, rsa-sha1 rejected |
| `npm audit --omit=dev` | 1 moderate: `fast-xml-parser <=5.12.0` quadratic-time DoS (GHSA-7cfw-w2rf-f3jc), reached through the BIMI/VMC code, not the DKIM path. The repo gate `scripts/check-production-audit.mjs` fails only on high/critical, so it would not fail. | not run | not run | none |
| Import cost | 91-152 ms, +16 MB RSS | | | 1-2 ms |
| Verify time (injected DNS, RSA-2048) | 10 KiB 0.6-0.8 ms; 5 MiB 28-51 ms; 25 MiB 139-179 ms | | | 10 KiB 0.2-0.3 ms; 5 MiB 19-44 ms; 25 MiB 100-225 ms |

`dkim` and `dkim-verifier` were assessed from registry metadata only (age, version, size); neither was exercised, because `dkim` is four years stale and `dkim-verifier` is a 0.0.x single-author package for a security control.

### What was proven (22-case suite `test/dkim.test.mjs`, plus `test/dkim-adapter.test.mjs`)

All messages are signed with **mailauth's signer** (independent of the hand-rolled code) using throwaway RSA-2048, RSA-1024 and Ed25519 keys; DNS is faked by an injected resolver, no network.

| Case | Result |
| --- | --- |
| Valid signature, c=relaxed/relaxed, simple/simple, relaxed/simple, simple/relaxed, RSA and Ed25519 | `pass`, aligned |
| Whitespace rewrap in transit (relaxed) / same change under simple | pass / fail, as the RFC says |
| Trailing blank lines appended in transit | pass under both canonicalizations |
| Body tamper | `fail`, reason `body-hash-mismatch` (mailauth default mode says `neutral`, `strict: true` says `fail`) |
| Header tamper (Subject; From swap) | `fail`, `bad-signature` |
| Header added after signing but not in `h=` | still `pass` |
| `x=` expired (clock injected) | `fail`, `expired`; just before expiry `pass` |
| Unsigned message | `none` |
| `d=other.example` with From `example.org` | `pass` but `aligned=false` |
| `d=mail.example.org` with From `example.org` | `pass`, `aligned=relaxed` (my alignment is an approximation of the organizational domain; production DMARC alignment needs the Public Suffix List, mailauth's `status.aligned` uses `tldts`) |
| **`l=10` signature plus appended attacker text** | hand-rolled: `policy`, flag `body-length-limited`, `unsignedBytes>0`. mailauth default: `pass` with `status.underSized>0` (**the caller must check it**); the wrapper converts it to `policy`. Even the unmodified `l=` message is `policy` because its tail is unsigned. |
| `l=` larger than the body | `fail` |
| Missing key (NXDOMAIN) | `neutral`; DNS timeout `temperror` |
| Revoked key (`p=` empty) | `neutral`, `key-revoked`; 1024-bit key with `minRsaBits: 2048` `policy`, default accepts with warning |
| Origin + forwarder signatures | `pass` aligned if any aligned signature passes; forwarder-only signature passes but `aligned=false` |
| Duplicate From headers | no single author domain, `aligned=false` |
| Both backends on one conformance table (valid RSA/Ed25519, body/header tamper, unsigned, misaligned, expiry, `l=`) | identical verdicts |

Strict mailauth matrix: `evidence/proof3-mailauth-strict-matrix.txt` (4 canonicalization/algorithm combinations: valid pass, body tamper fail, header tamper fail; unsigned none).

Not proven: no real-world message was verified (no real mail available here), no DNS lookup was made, no CNAME or multi-string TXT handling beyond what the injected resolver supplies, no IDN domains, no ARC, no bare-LF messages.

### Should Cloudflare's `Authentication-Results` be trusted? — Recommendation

Official guidance (https://developers.cloudflare.com/email-service/api/route-emails/email-handler/, section "Authentication results"):

- "Email Routing checks Sender Policy Framework (SPF), DomainKeys Identified Mail (DKIM), and Domain-based Message Authentication, Reporting & Conformance (DMARC) before it invokes your Worker. It prepends an Authentication-Results header with its results."
- "Do not use `message.headers.get("authentication-results")` to make authentication decisions. Headers joins repeated fields into one string, so you cannot reliably tell where Cloudflare's field ends. The authentication service identifier (`authserv-id`) does not establish who added a field."
- "Use an RFC 8601 parser to read only the first Authentication-Results field and verify that its authserv-id is mx.cloudflare.net. If that field is missing, does not parse, or has a different identifier, treat Cloudflare's results as unavailable. Do not search later fields for a match."
- "An SPF or DKIM pass alone does not show that the authenticated domain aligns with the domain in the message's From header. Use the DMARC result if your policy requires that alignment."

**Recommended single design (implemented in `cloudflare/email-worker.mjs`, tested):**

1. The **Worker** (running inside Cloudflare, reading `message.raw`) extracts the first `Authentication-Results` field, checks `authserv-id == mx.cloudflare.net`, and sends only a normalised verdict in its own header `x-dude-cf-auth: spf=pass; dkim=pass; dmarc=pass` (or `unavailable; reason=...`). A spoofed second field is ignored; a spoofed first field with another authserv-id yields `unavailable` (tests).
2. The **Hub** trusts `x-dude-cf-auth` **only on `POST /api/v1/ingest/mail`**, because that route requires the `ingest:mail` bearer token, which proves the request came from the Worker. The Hub never parses `Authentication-Results` out of the raw message and ignores it for Gmail, Graph and IMAP channels, where nothing vouches for it.
3. The Hub **verifies DKIM itself** from the raw bytes (mailauth strict). It cannot recompute SPF (it never sees the connecting IP), so SPF and the SPF half of DMARC come only from the Worker's verdict.
4. Accept rule: `authenticated = (Hub DKIM pass with aligned=From domain) OR (x-dude-cf-auth dmarc=pass)`; then apply the owner's sender allowlist to the From address; otherwise drop, count and audit. A sender that is spoofing the From of an allowlisted address fails both legs.
5. Residual risk: an attacker who steals the `ingest:mail` token can post any verdict. Mitigation is the token's existing properties (hashed, scoped to this one route, revocable, rate limited at 120/min) plus the Hub's own DKIM leg, which does not depend on the token.

**DKIM library recommendation: `mailauth` 8.2.0, `strict: true`, wrapper `src/dkim-mailauth-adapter.mjs`.** Reasons: DKIM is a security control where subtle canonicalization or header-selection mistakes become forgery paths, which is exactly the "genuinely fiddly" exception in AGENTS.md; mailauth has years of production use and is maintained by the authors of `postal-mime` and `imapflow`; strict mode follows RFC 6376/8301/8463; the cost (19 MB installed, 1 MB bundled, one moderate advisory outside the DKIM path) is acceptable for a Hub. The hand-rolled verifier is a viable zero-dependency alternative that passes the same conformance table, but it has had no real-world mail, no IDN or PSL handling and no maintainer; keep it as the fallback if the dependency cost is rejected.

---

## 4. Cloudflare Email Worker — source, deploy script, temporary failure

### 4a. Source and tests — verified by running

`cloudflare/email-worker.mjs` (dependency-free ES module, 83 lines) and `test/email-worker.test.mjs` (10 tests, stubbed `fetch` and `message`; **not run on workerd**).

Behaviour:
- Reads bindings `INGEST_URL`, `INGEST_TOKEN`; optional `ON_FAILURE` (`retry` default, or `forward`) and `FALLBACK_ADDRESS`.
- `message.raw` is single-use, so it is `tee()`d: one branch is read only up to the end of the header block (cap 256 KiB) to compute the Cloudflare verdict, the other streams to the Hub through `FixedLengthStream` when available (known length, no chunked upload; **untested on workerd**).
- `POST` with `Authorization: Bearer`, `content-type: message/rfc822`, `x-dude-envelope-from`, `x-dude-envelope-to`, `x-dude-raw-size`, `x-dude-cf-auth`; 25 s abort timeout.
- Hub 2xx: done. Hub **413**: `setReject("Message too large")`. Everything else (5xx, 401/403/429, network error, timeout): **throw**, or `forward` to the fallback when configured (a failing forward also throws). `setReject` is never used for transient errors.
- The Hub is expected to answer 2xx for mail it drops (not allowlisted), so senders get no bounce (no backscatter).

### 4b. Deploy script — builders and `--dry-run` verified by running; live run BLOCKED-NEEDS-OWNER

`src/cf-requests.mjs` (pure builders), `src/cf-deploy.mjs` (CLI, `fetch` only, no SDK), `test/cf-requests.test.mjs` (6 tests incl. a CLI `--dry-run` run with fake tokens in the environment, asserting the tokens never appear in output). Dry-run output: `evidence/proof4-deploy-dry-run.txt`. Requests, in order:

1. `GET /client/v4/zones?name=<domain>` (resolve zone id; skipped with `--zone-id`).
2. `GET /client/v4/zones/{zone}/email/routing` (confirm Email Routing is enabled; the script stops with an instruction if not).
3. `PUT /client/v4/accounts/{account}/workers/scripts/{name}`: `multipart/form-data`, part `metadata` (JSON: `main_module`, `compatibility_date`, `bindings` of type `plain_text` for `INGEST_URL`/`ON_FAILURE`/`FALLBACK_ADDRESS`, `keep_bindings: ["secret_text"]`) and the module part `email-worker.mjs` as `application/javascript+module`.
4. `PUT .../scripts/{name}/secrets` with `{name:"INGEST_TOKEN", text:..., type:"secret_text"}` (the token is a secret binding, never `plain_text`, never in the script).
5. `GET /zones/{zone}/email/routing/rules` (find an existing rule for the address, so a re-run updates instead of duplicating).
6. `POST /zones/{zone}/email/routing/rules` (or `PUT .../rules/{id}`): `matchers:[{type:"literal",field:"to",value:"save@<domain>"}]`, `actions:[{type:"worker",value:["<script>"]}]`, `enabled:true`.

Doc support (fetched 2026-12-07):
- Script upload: "For ES module and other module-based Workers, use `multipart/form-data` with a JSON `metadata` part whose `main_module` field names the entrypoint file." and "Raw `application/javascript` ... request bodies accept only legacy service-worker syntax ... They do not accept ES module syntax such as `export default`." — https://developers.cloudflare.com/api/resources/workers/subresources/scripts/methods/update/
- Secret: "Add a secret to a Worker script by creating a new version with that secret." (`PUT /accounts/{account_id}/workers/scripts/{script_name}/secrets`, body `{name, text, type: "secret_text"}`) — https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/secrets/methods/update/
- Rule: "Creating or updating a rule requires exactly one matcher.", action type `"drop" or "forward" or "worker"`, "value: List of values for the action. Currently limited to a single value." — https://developers.cloudflare.com/api/resources/email_routing/subresources/rules/methods/create/

Unverified details (flagged, owner live run will show): that `keep_bindings: ["secret_text"]` preserves the secret across re-uploads (the reference only says "List of binding types to keep from previous_upload"); whether a zone-scoped "Email Routing Rules Read" permission exists by that name (the list endpoint's reference names only `Email Routing Account Rules Read`); that the secrets `PUT` works before the first version is deployed (the script does the upload first).

**Scoped API token permission groups** (names from each endpoint's "Accepted Permissions"; dashboard labels in parentheses):

| Scope | Permission | Used for |
| --- | --- | --- |
| Account, this account only | `Workers Scripts Write` (Workers Scripts: Edit) | step 3 and 4 |
| Zone, this zone only | `Email Routing Rules Write` (Email Routing Rules: Edit) | step 6 |
| Zone, this zone only | `Zone Zone Read` (Zone: Read) | step 1 |
| Zone, this zone only | `Zone Settings Read` (Zone Settings: Read) | step 2 |
| Zone, this zone only | Email Routing rules read (name UNVERIFIED; if token creation offers `Email Routing Rules: Read` add it) | step 5 |

Email Routing itself should be enabled once by the owner in the dashboard (enabling via API needs `Zone Settings Write` and adds MX/SPF records; the script deliberately does not do that).

**Exact owner steps for the live deploy check**
1. Cloudflare dashboard, create the token above, scoped to the one account and one zone, short expiry (for example 1 day). Keep it in your password manager only.
2. In the dashboard enable Email Routing for the domain (adds the MX and SPF records).
3. Start the stand-in ingest endpoint: `INGEST_TOKEN=<any long random string> node src/ingest-stub.mjs 8787`, then `cloudflared tunnel --url http://localhost:8787` and note the `https://<random>.trycloudflare.com` URL.
4. Dry-run first: `node src/cf-deploy.mjs --dry-run --account-id <ACCOUNT_ID> --domain <your-domain> --ingest-url https://<random>.trycloudflare.com/api/v1/ingest/mail`.
5. Live: in a shell where the values are not echoed or saved, `CF_API_TOKEN=... INGEST_TOKEN=<same string as step 3> node src/cf-deploy.mjs --account-id <ACCOUNT_ID> --domain <your-domain> --ingest-url <same URL>`. Expect six `ok` lines.
6. Send one mail to `save@<your-domain>` from an ordinary mailbox. Expect the stub to log `202 { bytes, sizeMatchesHeader: true, cfAuth: 'spf=...; dkim=...; dmarc=...', from, to }`.
7. Revoke the API token afterwards.

### 4c. Temporary-failure behaviour — **documented only; the docs settle the question**

URL: https://developers.cloudflare.com/email-service/api/route-emails/email-handler/ (reached from the older https://developers.cloudflare.com/email-routing/email-workers/runtime-api/; page "Last updated Dec 2, 2026"). Quotes:

- "Call `message.setReject(reason)` to reject an email with a permanent `5xx` SMTP error. The sending mail server should not retry the same delivery."
- "Use `setReject()` only for intentional permanent rejections ... For transient errors that the sending mail server should retry, let an exception propagate instead of calling `setReject()`."
- "Use `message.setReject()` for an intentional, permanent rejection. For a transient failure, such as a database outage or a forwarding timeout, let the error propagate. **Cloudflare returns a temporary `4xx` SMTP response, so the sending mail server can retry according to its own retry policy.** If you catch the error to log it, rethrow it instead of calling `message.setReject()`."
- "Work you pass to `ctx.waitUntil()` can delay the final SMTP reply even after your `email()` function returns. ... If the sending server times out while waiting for the reply, it can retry even if your handler already completed its work." — consequence: the Worker must not do slow work after the response, and the Hub must be idempotent on Message-ID (PD-192 already dedupes on it).
- "Each invocation handles one envelope recipient ... A retry can invoke your handler for that earlier recipient again." — same idempotency point.
- Size: https://developers.cloudflare.com/email-service/platform/limits/ "Inbound message size | 25 MiB | Messages larger than this are rejected"; "On the Workers Free plan, complex handlers may exceed these limits and fail to process a message. Failed invocations appear in Workers logs with the `EXCEEDED_CPU` error."

What is **not** settled by docs: how long a real MTA keeps retrying (sender policy; Postfix defaults to days, hosted providers vary), and whether the Worker's tee'd streaming upload stays within Free-plan CPU limits for a 25 MiB message (use the Paid plan if `EXCEEDED_CPU` appears).

**Recommendation:** keep the throw-to-retry design as the primary path (no fallback mailbox required). Keep `ON_FAILURE=forward` + an IMAP-polled fallback mailbox as an owner-selectable option for owners who cannot tolerate sender-side delays. PD-192's "setReject is permanent" claim is confirmed by the same page.

**10-minute live confirmation the owner can run (BLOCKED-NEEDS-OWNER)** after the deploy check above:
1. *Baseline.* Stub running, tunnel up. `nslookup -type=MX <your-domain>` (expect `route1.mx.cloudflare.net` and friends). From a network that allows outbound port 25 (a VPS or WSL on a permissive network): `node src/smtp-probe.mjs --mx route1.mx.cloudflare.net --to save@<your-domain> --from probe@<a-domain-you-control>`. Expect `FINAL REPLY CODE: 250 -> accepted` and a stub line. (Without port 25 access, send from Gmail instead and read the stub log.)
2. *Outage.* Stop the tunnel (Ctrl+C in the `cloudflared` window), or `touch FAIL` in the stub's folder for a 503. Run the same probe command again. **Expected per docs: `FINAL REPLY CODE: 4xx -> TEMPORARY failure (sender retries)`.** If you sent from Gmail, expect the message to stay queued and later a "Delivery Status Notification (Delay)" rather than an immediate bounce.
3. *Recovery.* Restore the tunnel or `rm FAIL`. Within the sender's retry interval (or by re-running the probe) the mail is accepted; the stub logs a `202` for it. Record the reply codes from steps 1-3 in this file. If step 2 shows a `5xx`, the docs are wrong for this account: switch to `ON_FAILURE=forward` and record the finding.

---

## 5. Microsoft Graph — **documented only; live checks BLOCKED-NEEDS-OWNER**

Docs were fetched on 2026-12-07; quotes are verbatim from the pages.

### 5a. Teams self-chat (Chat.Read) — personal vs work

- **Personal Microsoft accounts: not supported (documented, high confidence).**
  - List chats, https://learn.microsoft.com/en-us/graph/api/chat-list?view=graph-rest-1.0 permission table: "Delegated (work or school account): Chat.ReadBasic, Chat.Read, Chat.ReadWrite"; "Delegated (personal Microsoft account): Not supported."
  - List chat messages, https://learn.microsoft.com/en-us/graph/api/chat-list-messages?view=graph-rest-1.0: "Delegated (work or school account): Chat.Read ... Delegated (personal Microsoft account): Not supported. Not supported." `GET /me/chats/{chat-id}/messages`.
  - Your belief is **confirmed**: no Teams chat API exists for delegated personal accounts in these references.
- **Work accounts:** `Chat.Read` is the least-privileged delegated permission to list messages, and `GET /me/chats` is documented. Its permission definition (https://learn.microsoft.com/en-us/graph/permissions-reference): "Chat.Read ... Allows an app to read 1 on 1 or group chats threads, on behalf of the signed-in user. AdminConsentRequired: No".
- **The self-chat specifically is not in the official reference.** The `chatType` enum is only "group, oneOnOne, meeting, unknownFutureValue" (https://learn.microsoft.com/en-us/graph/api/resources/chat?view=graph-rest-1.0), and neither the list nor the messages page mentions `48:notes` or a self-chat. The only source is a Microsoft Q&A thread from 2022 (https://learn.microsoft.com/en-us/answers/questions/908538/chat-id-returns-unknown-error): Microsoft employee: "48:notes is the threadId for self chat aka, messgaing with your self"; "48:notes for your user would not be created in our db until you folks actually send a message to yourself just like any other chat."; users reported `{"errorCode":0,"message":"Notes is not flighted"}` from `/v1/chats/48:notes`, and one reported "Even if the feature seems to have been rolled out on our tenant, and I already sent a message to myself in the Teams client, I cannot get information from my "48:notes" chat from the Graph API." No accepted answer. **Treat work-account self-chat read as unproven.**
- **Identifying the self-chat:** there is no documented filter. `GET /me/chats?$filter=chatType eq 'meeting'` (from the brief) is not the way: `meeting` is for meeting chats. The candidate methods are (1) `GET /me/chats/48:notes` directly (what `getSelfChat()` does, returning `unavailable` with status and code instead of throwing); (2) `GET /me/chats?$expand=members` and look for a chat whose only member is the signed-in user (note the documented caveat that `$expand=members` returns at most 25 members). Both are for the owner's live check to decide.
- **Polling shape (documented):** `GET /me/chats/{id}/messages` supports only newest-first ordering and `$filter` on `lastModifiedDateTime gt` / `createdDateTime lt` when the same property is in `$orderby`, `$top` max 50. The delta function for chat messages (`GET /users/{id}/chats/getAllMessages/delta`) lists delegated work and personal as "Not supported" (application `Chat.Read.All` only; https://learn.microsoft.com/en-us/graph/api/chatmessage-delta?view=graph-rest-1.0), so the connector polls by `lastModifiedDateTime`. Throttle (https://learn.microsoft.com/en-us/graph/throttling-limits): `GET /me/chats` is 1 request/second per user; `GET /chats/{chat-id}/messages` is 1 request/second per chat.

### 5b. OneNote

- **Personal and work: supported (documented).** https://learn.microsoft.com/en-us/graph/integrate-with-onenote: "Microsoft Graph lets your app get authorized access to a user's OneNote notebooks, sections, and pages in a personal or organization account." and "The location can be user notebooks on Microsoft 365 or consumer OneDrive, group notebooks, or SharePoint site-hosted team notebooks on Microsoft 365."
- **Scope:** `Notes.Read` is listed for both "Delegated (work or school account)" and "Delegated (personal Microsoft account)" (https://learn.microsoft.com/en-us/graph/api/onenote-list-notebooks); permission definition: "Notes.Read ... Allows the app to read OneNote notebooks on behalf of the signed-in user. AdminConsentRequired: No. The Notes.Read delegated permission is available for consent in personal Microsoft accounts."
- **App-only retired: confirmed.** https://learn.microsoft.com/en-us/graph/integrate-with-onenote: "The Microsoft Graph OneNote API will no longer support app-only authentication effective March 31, 2025. We recommend that you update your solutions to use delegated authentication." and "The Microsoft Graph OneNote API doesn't support app-only authentication." Delegated only, which is what a Hub connector uses anyway.
- **Throttling** (https://learn.microsoft.com/en-us/graph/throttling-limits): "Limit per app per user (delegated context): 120 requests per 1 minute and 400 per 1 hour"; "Five concurrent requests"; "The resources listed earlier don't return a Retry-After header on 429 Too Many Requests responses." The client therefore falls back to exponential backoff with jitter (tested).
- **Page content:** `GET /me/onenote/pages/{id}/content[?includeIDs=true]` returns HTML; `GET .../pages` returns 20 per page by default with `@odata.nextLink` (https://learn.microsoft.com/en-us/graph/onenote-get-content).
- **Resources:** "an `img` tag includes endpoints for the original image in the `data-fullres-src` attribute and the optimized image in the `src` attribute"; "An `object` tag includes the endpoint for the file resource in the `data` attribute"; "Getting a collection of resources is not supported." The doc's example URLs use `www.onenote.com`, so `getResource()` re-points any `.../resources/{id}/$value` URL at `/me/onenote/resources/{id}/$value` on Graph, and the same-origin guard stops the bearer token going anywhere else (tested).
- **Ink:** not in the official reference. A Microsoft Q&A answer (https://learn.microsoft.com/en-us/answers/questions/666739/retrieving-inknode-from-onenote-using-graph) says "If you want to retrieve the InkNode content of the OneNote page, can try use includeinkML=true", and the asker saw two XML parts, the first with `<!-- InkNode is not supported -->` and the second with the ink nodes. So ink as InkML is **community-documented, unconfirmed**, response may be multipart.
- **Work-only failure modes** (https://learn.microsoft.com/en-us/graph/onenote-error-codes): OneDrive libraries with more than 5,000 OneNote items or 20,000 items cannot be queried, and "The user's personal OneDrive for Business site isn't provisioned, which is required to access notebooks."

### 5c. Outlook mail delta

- https://learn.microsoft.com/en-us/graph/api/message-delta?view=graph-rest-1.0: `GET /me/mailFolders/{id}/messages/delta`; least privilege `Mail.ReadBasic` (work and personal), `Mail.Read` higher. `Mail.Read` delegated: AdminConsentRequired No, and "The Mail.Read delegated permission is available for consent in personal Microsoft accounts." Same endpoint for personal and work.
- Folder watching: delta is **per folder** (`mailFolders/{id}`); the well-known name `inbox` works as `{id}`.
- **Category watching cannot be a server-side delta filter:** "There is limited support for $filter and $orderby: The only supported $filter expresssions are $filter=receivedDateTime+ge+{value} or $filter=receivedDateTime+gt+{value}. The only supported $orderby expression is $orderby=receivedDateTime+desc." So the connector either runs delta on the chosen folder with `$select=...,categories` and filters `categories` client-side (applying a category produces an `updated` change), or polls `GET /me/messages?$filter=categories/any(c:c eq 'X')` (implemented and tested as `listMessagesByCategory`). Delta tokens are opaque; query options must be on the first request (they are encoded in the returned links); `Prefer: odata.maxpagesize=N` is supported. 410/`syncStateNotFound` handling (full resync) is implemented, but the exact error Graph returns when a token expires is not documented on the page I read; the client treats 410 and `syncStateNotFound`/`resyncRequired` as resync.
- Outlook limits (https://learn.microsoft.com/en-us/graph/throttling-limits): "10,000 API requests in a 10-minute period", "Four concurrent requests" per app and mailbox.

### 5d. OAuth specifics

- **Authority** (https://learn.microsoft.com/en-us/entra/identity-platform/v2-protocols-oidc): "common: Users with both a personal Microsoft account and a work or school account from Microsoft Entra ID can sign in"; "organizations: Only users with work or school accounts"; "consumers: Only users with a personal Microsoft account"; "when using the common or consumers authority for personal Microsoft accounts, the consuming resource application must be configured to support such type of accounts in accordance with signInAudience." Use `common` with the "any organizational directory and personal Microsoft accounts" registration; use `consumers`/`organizations` when a connection is known to be one kind (and request scopes accordingly: do **not** request `Chat.Read` on a personal connection).
- **Redirect URI** (https://learn.microsoft.com/en-us/entra/identity-platform/reply-url): "Redirect URIs must begin with the scheme https, with exceptions for some localhost redirect URIs." and "HTTP: The HTTP scheme (http://) is supported only for localhost URIs". So a self-hosted Hub needs an `https://` callback on its public (or LAN with a valid certificate) name, or a `http://localhost` loopback URI for a local-only flow; the registration can list several. Device code (https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-device-code) needs no redirect URI and works for personal accounts with `/consumers` or `/common`, but a tenant can block it by policy (not verified).
- **PKCE** (https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow): `code_challenge` "is now recommended for all application types, both public and confidential clients". **Secret or not:** "Public clients, which include native applications and single page apps, must not use secrets or certificates when redeeming an authorization code." A Hub that registers as a **public client** (platform "Mobile and desktop applications", "Allow public client flows") uses PKCE and no secret; a Hub registered as a **Web** (confidential) app may use a secret or certificate ("For best security, we recommend using certificate credentials"). Which of the two Microsoft accepts for an `https://hub.example.net/...` redirect with `common` on both account types is a live check (owner list).
- **Refresh token lifetime** (https://learn.microsoft.com/en-us/entra/identity-platform/refresh-tokens): "24 hours for single-page applications. ... 90 days for all other scenarios", revocable at any time. Poll at least every few weeks so the token stays active; the connector must surface "re-sign-in needed". Request `offline_access`. (Documented 90 days default; tenant policy may shorten it; the page does not separately state personal-account lifetimes.)
- **Consent in employer tenants** (https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/configure-user-consent): "By default, all users are allowed to consent to applications for permissions that don't require administrator consent." Per the permissions reference, `Chat.Read`, `Mail.Read` and `Notes.Read` (delegated) are all "AdminConsentRequired: No", so on paper they are user-consentable. In practice (https://learn.microsoft.com/en-us/entra/identity-platform/publisher-verification-overview): "Beginning November 2020, if risk-based step-up consent is enabled, users can't consent to most newly registered multitenant apps that aren't publisher verified", and the built-in `microsoft-user-default-low` policy allows consent only "for apps from verified publishers and apps that are registered in your tenant, and only for permissions that you classify as low impact." A self-registered multi-tenant app is unverified, and verification needs a Cloud Partner Program account and a publisher domain, so **expect employer tenants to require admin consent or to block the app**. The plan already provides the fallback (forward or copy).
- **Inference (not verified):** if the owner registers the app **inside the employer tenant** (default users may register apps), "apps that are registered in your tenant" can be user-consented for low-impact permissions. That is why the connection record should carry its own client id and authority.

### 5e. Prototype — verified by running

`src/graph-client.ts` (erasable TypeScript, runs on Node 24 type stripping) with `test/graph-client.test.mjs` (17 tests against a local `node:http` fake): bearer token on every request; `@odata.nextLink` paging; a `nextLink` on another origin is refused and that origin receives zero requests; 429 `Retry-After` in seconds (and HTTP-date parsing) honoured exactly; 429 without `Retry-After` uses capped exponential backoff with jitter; retries stop at `maxRetries`; 503 retried; exactly one forced token refresh on 401 and no loop; delta rounds across `nextLink` to `deltaLink`, `@removed` separated, `Prefer: odata.maxpagesize` and `$select` sent, 410 and `syncStateNotFound` signal resync; category-filter quoting; OneNote HTML, `data-fullres-src` preference, resource download re-pointed at Graph; `getSelfChat()` never throws; chat-message query shape; the live probe `src/graph-live-check.mjs` runs end to end against the fake.

### 5f. Owner checklist — BLOCKED-NEEDS-OWNER

**Tier 1 (about 5 minutes per account, no Azure registration):**
1. Open Graph Explorer (https://developer.microsoft.com/graph/graph-explorer) and sign in with the account. Under "Modify permissions" consent to `User.Read`, `Notes.Read`, `Mail.Read`, `Chat.Read` (on the personal account, expect `Chat.Read` to be refused or unusable, which is the documented outcome).
2. Open the "Access token" tab, copy the token. In a shell, **without saving it to a file**: `GRAPH_TOKEN=<token> node src/graph-live-check.mjs --label personal` and again for the work account with `--label work`. It prints one PASS/FAIL row per read and never prints bodies or the token. Record both tables below.
3. Expected: personal: `/me`, notebooks, sections/pages, page content, mail delta PASS; `/me/chats` and `48:notes` FAIL (documented "Not supported"). Work: all except possibly the self-chat PASS; if `48:notes` fails, note status and code and whether you sent yourself a message in Teams first, then try `GET /me/chats?$top=50` in Graph Explorer and look for the self-chat by member list.
4. Work account: send yourself one Teams message first (the self-chat "would not be created in our db until you ... send a message to yourself").

**Tier 2 (about 10 more minutes; proves the Hub-style OAuth):** Azure portal, Microsoft Entra, App registrations, New registration:
- Supported account types: **Accounts in any organizational directory and personal Microsoft accounts** (authority `common`).
- Redirect URI: platform **Web** with `https://<your-hub-host>/api/v1/connectors/microsoft/callback` (placeholder; any https URL you control or the Hub's tunnel name), or platform **Mobile and desktop applications** for the public-client test with "Allow public client flows" = Yes. Try the public-client variant first (no secret to rotate, PKCE only); if the portal or sign-in rejects it for the https redirect, use Web plus a client secret kept only in the Hub's secret store.
- API permissions, Microsoft Graph, **Delegated**: `User.Read`, `offline_access`, `Notes.Read`, `Mail.Read`, `Chat.Read`. Do not add any application permission. Do not click "Grant admin consent" unless testing an employer tenant that you administer.
- No client secret is needed for the public-client variant. Record: the sign-in screens each account shows, whether the employer tenant showed "Need admin approval" or an "unverified" warning, whether the refresh token flow returns `refresh_token` (needs `offline_access`) and its `refresh_token_expires_in` if present.
- Run the same `graph-live-check` with a token obtained through the app. Record the result table for both accounts.

Results to fill in by the owner:

| Account | `/me` | notebooks | pages+content | mail delta | `/me/chats` | `48:notes` | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| personal | | | | | | | |
| work | | | | | | | |

---

## 6. File map

| Path | Purpose |
| --- | --- |
| `RESULTS.md` | this file |
| `package.json`, `package-lock.json`, `.gitignore` | spike-local dependencies (`postal-mime`, `mailauth`, `dompurify`, `jsdom`, `linkedom`); `node_modules/` and `out/` are ignored |
| `src/gen-fixtures.mjs`, `parse-in-worker.mjs`, `mail-parse-worker.mjs`, `mail-pipeline-worker.mjs`, `run-parse-proof.mjs`, `run-under-limit-stress.mjs` | proof 1 |
| `src/thread-group.mjs` | proof 1, threads |
| `src/sanitize-mail-html.mjs` | proof 2 |
| `src/dkim-verify.mjs`, `dkim-mailauth-adapter.mjs`, `dkim-bench.mjs`, `dkim-strict-matrix.mjs` | proof 3 |
| `cloudflare/email-worker.mjs`, `src/cf-requests.mjs`, `cf-deploy.mjs`, `ingest-stub.mjs`, `smtp-probe.mjs` | proof 4 |
| `src/graph-client.ts`, `src/graph-live-check.mjs` | proof 5 |
| `test/*.test.mjs` | 87 tests, `npm test` |
| `evidence/` | captured outputs (`all-tests.txt` is the final `npm test` run, 87 passed) |

---

## 9. Shipped in Milestone 906 (addendum)

The production Worker is `workers/email-worker/src/email-worker.ts` (typed, specced with a fake message, env and fetch), embedded in the Hub by `scripts/generate-email-worker.mjs` and uploaded by the Hub's deploy action (`POST /api/v1/savesphere/mail/worker/deploy`, `apps/hub/src/savesphere/mail/mail-worker-deploy.ts` and `cloudflare-client.ts`). Changes from the spike prototype in `cloudflare/email-worker.mjs`: the binding is `HUB_URL` (the Worker appends `/api/v1/ingest/mail`) and `FORWARD_TO` replaces `FALLBACK_ADDRESS`; the raw message is read once (capped at 25 MiB) instead of tee'd, so the byte count sent in `x-dude-raw-size` is the count actually read; the verdict is the Hub contract's closed set (`dmarc=pass|fail|none|unavailable`) taken from the first `Authentication-Results` field only; the timeout is 20 s; any non-2xx other than 413 throws. The spike's deploy script and request builders remain as the evidence for the REST calls; the live runs in sections 4b and 4c are still owed.
