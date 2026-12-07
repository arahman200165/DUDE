# 32-SS3 Hub spike results

Date: 2026-12-07. Host: Windows 11, Node v24.21.0. Spike folder: `docs/delivery/spikes/ss3/hub/` (own `package.json`, `node_modules` and `bin/` git-ignored; nothing outside this folder was modified, nothing committed, no root `npm install`).

## Summary and recommendation (proof 5)

Overall: **GO for the Hub track of 32-SS3**, on the condition that the plan changes in the list below are made first. Nothing blocked; no step needed elevation, a login or a paid service. Four of the five proofs passed outright, one decision in PD-190 changes (DOMPurify), and one ceiling in PD-161 does not hold for a 3 MiB document.

### Verdict table

| # | Proof (decision) | Verdict | Headline numbers |
|---|---|---|---|
| 1 | SSRF-safe fetcher (PD-190) | PASS, 6 gaps in the existing guard closed in the prototype | 86 of 86 tests; existing `classifyAddress` caught 46 of 52 literals, `extraClassify` adds 6to4, Teredo, site-local, SIIT, discard, local-use NAT64; DNS rebinding defeated with a pinned socket (resolver consulted once); 6 redirect cases refused per hop; default 10 s timer fires at 10 007 ms; real `example.com` 200 in 270 ms |
| 2 | Readability + server DOM in a limited worker (PD-190) | PARTIAL: pipeline passes with linkedom, DOMPurify cannot run on linkedom | linkedom 7.1 MB install, 0.9 MB bundle that runs, 139 to 305 ms cold load, 5 MiB real page in 1.0 s; jsdom 22.7 MB, 10.7 MB bundle that fails to load, 5 MiB page OOM or hang; DOMPurify on linkedom fails OPEN; pre-scan 0.1 to 11 ms; 67 of 67 XSS tests |
| 3 | yt-dlp under the archive sandbox (PD-191) | PASS, 4 plan gaps | 16 of 16 tests; no config, plugin, cookie or env leak; process TREE killed on timeout (0 stray processes) and on size cap; 22 hostile hosts refused before spawning and 5 hostile URL strings inert; real YouTube downloads (629 KB, 25.3 MB) only with a JS runtime |
| 4a | Markdown to doc to Markdown fixpoint | PASS | 8 of 8 corpus files, plus a generated 3.2 MB document, are fixpoints after one pass; front matter stripped and returned separately |
| 4b | Doc validates in the real editor schema | PASS | every corpus doc, the 3.2 MB doc and 280 fuzz mutations pass `ProseMirror Node.check()` through the repo's own extension set |
| 4c | Large docs: 64 KiB transactions, PD-161 ceilings | PARTIAL | largest update 52 510 B (limit 64 KiB, ceiling 256 KiB): PASS; encoded state of a 3.2 MB structured doc 4.38 MB (104.5% of 4 MiB): FAIL; fits up to about 3.0 MiB at 2% formatted words, about 2.0 MiB at 13%; build 0.2 to 0.6 s after the `applyDelta` fix (37 s before it) |
| 4d | Minimal-diff apply keeps block IDs | PASS | one-paragraph edit in 500 blocks: 1 modified, all 500 IDs and `Y.XmlElement`s identical, 76-byte update (naive rebuild 166 435 bytes); insert, delete, move (delete+insert, ID kept), concurrent fork merge (3 edits survive, 499 blocks; naive rebuild loses an edit and doubles to 999), `mergeText3` three-way, 280-mutation fuzz |

### Chosen libraries

| Need | Choice | Version | Reason |
|---|---|---|---|
| Server DOM | `linkedom` | 0.18.15 | 3x smaller install, bundles to 0.9 MB for the SEA (jsdom 10.7 MB does not load), 3x faster, survives the many-attributes and 5 MiB cases jsdom dies on |
| Article extraction | `@mozilla/readability` | 0.6.0 | the only mature option; works on linkedom with `serializer: el => el` and `maxElemsToParse` as a second line |
| HTML to Markdown and sanitiser | hand-written allowlist converter (about 70 lines, `pipeline.mjs` `toMarkdown`) | none | turndown drops tables without a second package and drags a second DOM; the allowlist doubles as the sanitiser and the output is text, so no mutation XSS |
| HTML sanitiser | none on the Hub (DOMPurify 3.5.1 only if jsdom is ever chosen) | | DOMPurify returns its input unchanged on linkedom; do not ship a fail-open path |
| Markdown parser | `markdown-it` | 15.0.3 (already in the lockfile) | `html: false`, two small custom rules (wikilink, `$$`), correct CommonMark tables, tasks and nesting |
| CRDT | `yjs` | 13.6.33 (already in the repo) | as is; write bulk text with `applyDelta` |
| Fetcher | Node built-ins (`node:https`, `node:dns`, WHATWG `URL`) plus the repo's `endpoint-guard.ts` | | no dependency; lift and extend the guard |
| Video archive | `yt-dlp` binary (owner-installed) | 2026.12.06 tested | sandbox is flags, scrubbed env, job directory, watcher, tree kill; needs an owner-set JS runtime (and ffmpeg for quality) |

### Go and no-go numbers to hold the implementation to

- SSRF: all 86 matrix tests must pass (every hostile case refused); default total timeout 10 s; caps html 5 MiB, image 5 MiB, icon 512 KiB; at most 5 redirects, each re-checked.
- Extraction: pre-scan refuses over 120 000 tags, depth over 400, over 200 attributes per tag, a tag over 1 MiB (3.6 ms on 5 MiB); child process with a 256 MB heap and a wall-clock kill (a heap limit alone does not stop CPU hangs: 15 of 44 benchmark rows needed the kill); the 5 MiB realistic page extracts in about 1 s on linkedom.
- Archive: wall-clock and byte watcher both kill the whole process tree; `--max-filesize` alone is not a cap.
- Documents: every update 64 KiB or less (measured max 52.5 KiB); an edit that changes one paragraph emits an update of under 100 bytes and touches no other element; the apply is linear in document size (180 ms for 2.1k blocks).
- State: plan on 1.0 byte of state per byte of prose, 1.25x for very short blocks, +50 bytes per formatted run; refuse above 4 MiB of ENCODED state, not above a source size.

### Gaps and risks that must become plan changes

1. PD-190: replace "Hub-side DOMPurify" with "linkedom, the allowlist converter as the sanitiser, assertion that nothing stores or serves HTML"; add the pre-scan, the 256 MB child-process heap and the wall-clock kill as stated requirements. If a feature will serve sanitised HTML, jsdom, a 1 MiB cap on what DOMPurify sees, the `data:` hook and an `isSupported` assertion come back.
2. PD-190 and the shared guard: add the six missing IPv6 forms to `classifyAddress` (6to4, Teredo, site-local, SIIT, discard, local-use NAT64), lift `net/safe-fetch` with a neutral error type (the guard says "The S3 endpoint ..."), a host-name denylist, and try every checked address in order; the test-only private-address seam must not exist in production.
3. PD-191: the hub needs an owner-set JS runtime path (YouTube fails without one) and an ffmpeg path, a "needs a JavaScript runtime" item state, `--no-plugin-dirs` in the fixed argument list with a spec (`--ignore-config` does not stop plugins), the byte watcher over `out/` and the temp dir (not the PyInstaller unpack dir), exit code 101 treated as success with `--max-downloads 1`, blob naming by hash, an entry-host address check, and a Linux `detached` process-group kill (Windows only was tested).
4. PD-161: a 3 MiB document does not fit in 4 MiB of state. Pick a source limit (about 2.5 MiB), raise the state ceiling, or refuse by encoded size; define it before the import and clipper limits are written.
5. PD-195 and the exporter: fix the nested-task indent in `noteToMarkdown`; accept or fix the lossy cases (table alignment, image title, adjacent lists merging, mixed task lists); store raw front matter beside the doc and re-emit it; read a trailing ` ^id` only from the Hub's own mirror and DUDE-format import; detect a same-block change on both sides before `mergeText3` and write the conflict file, because overlapping edits fuse.
6. Schema: there is no image node, so clipped images and attachments are links; decide that explicitly or add the node.
7. Implementation rule: bulk text goes in with `applyDelta` (the naive loop was 60x slower); keep `insertBlocksChunked` for any block over 64 KiB.
8. A move is delete plus insert (block ID kept, element replaced); a concurrent edit on the moved block's old element is lost. Accepted for external-editor round trips, to be stated in the plan.

### What could not be done, and why

- Linux and Docker behaviour of the yt-dlp kill, the SSRF fetcher and the worker model were not run (Windows only), although Docker is available; the brief asked for proofs, not a Linux matrix. The Linux kill path is a known work item.
- Pure playlist URLs, Instagram, TikTok, X and Facebook behind login walls, ffmpeg merging, disk-full and staging cleanup for yt-dlp were not exercised (no valid playlist IDs available offline from memory, no accounts, ffmpeg not installed).
- DOMPurify on linkedom: a shim made it initialise and then it died in `createNodeIterator`; I stopped there on purpose rather than ship a patched DOM under a sanitiser.
- A live Tiptap editor view bound to a doc written by the importer, and the Electron main mirror writer, were not built; the schema was checked headlessly with the repo's real extension set, which proves structure, not rendering.
- The benchmark fixtures are synthetic (one real-looking article repeated), not a crawl of real sites; limits are calibrated on them only. Some timing rows ran while other work used the CPU and are flagged where that happened.
- The only installs were inside this folder (`node_modules/`, git-ignored; `bin/yt-dlp.exe`, git-ignored); the root `package-lock.json` was not touched and nothing was committed.

---

## Proof 1: SSRF matrix for a safe fetcher — PASS (with 6 gaps in the existing guard, all closed in the prototype)

Files: `safe-fetch.ts` (prototype `safeFetch`), `resolve.ts`, `safe-fetch.matrix.test.ts` (node:test, 86 tests), `register.mjs` + `ts-resolve-hook.mjs` (maps the repo's `./x.js` imports to `.ts` so the spike imports `apps/hub/src/backup/destinations/s3/endpoint-guard.ts` by relative path).

Run:

```
cd docs/delivery/spikes/ss3/hub
node --no-warnings --experimental-transform-types --import ./register.mjs --test safe-fetch.matrix.test.ts
```

Result: `tests 86, pass 86, fail 0`, 12.0 s wall (10.0 s of it is the one test that proves the DEFAULT 10 s total timeout: measured fire at 10 007 ms). Note `--experimental-transform-types` (not just strip-types) is needed because the guard's `DestinationError` uses a parameter property.

What `safeFetch` does (PD-190): http/https only; ports 80/443 only (extra ports only through `testOnly.ports`); userinfo refused; WHATWG `URL` first (it normalises decimal/octal/hex/short IPv4 literals to dotted decimal, so the guard sees `127.0.0.1`); literal hosts classified without DNS; names resolved by us with `resolveAll` (injectable), refused if ANY answer is non-public; the socket is created with a `lookup` that returns only the CHECKED address (no second resolution; SNI/`Host` keep the name, TLS verification stays on); `agent:false`, `Connection: close`, `Accept-Encoding: identity`, no Cookie/Authorization, generic UA `Mozilla/5.0 (compatible; DUDE-Fetcher/1.0)`; at most 5 redirects, each re-run through the full check; one 10 s timer over DNS + all hops + body; body cap by `Content-Length` pre-check AND while streaming (html 5 MiB, image 5 MiB, icon 512 KiB); a compressed response is refused (a decompression-bomb surface we do not need); `onBlocked({reason, host, hop})` callback fires for each refusal and never carries the URL, path, query or userinfo (tested).

Matrix (all refused with the expected reason and `onBlocked` fired; literals are refused BEFORE the resolver is even called, tested with a resolver that throws):

| Case group | Cases | Result |
|---|---|---|
| Loopback, unspecified, RFC 1918 (10/8, 172.16/12, 192.168/16), link-local, metadata (169.254.169.254, Azure 168.63.129.16, Alibaba 100.100.100.200, AWS v6 fd00:ec2::), CGNAT 100.64/10, unique-local fc00::/7, multicast v4/v6, broadcast, 240/4 | 21 literals | refused |
| IPv4-mapped (`::ffff:127.0.0.1`, `::ffff:7f00:1`, to metadata, to RFC 1918), IPv4-compatible `::127.0.0.1` | 5 | refused |
| NAT64 `64:ff9b::/96` wrapping 127.0.0.1, 10.0.0.1, 192.168.1.1 (dotted tail), metadata | 4 | refused |
| Decimal `2130706433`, octal `0177.0.0.1`, `017700000001`, hex `0x7f.1`, `0x7f000001`, `0x7f.0.0.1`, short `127.1`, decimal metadata `2852039166`, `167772161`, `0` | 10 | refused |
| 6to4, Teredo, site-local fec0::/10, SIIT `::ffff:0:a.b.c.d`, discard `100::`, documentation `2001:db8::/32`, benchmark 198.18/15, 192.0.0/24, TEST-NET | 9 | refused (the first 6 only because of the gaps added below) |
| `localhost`, `LOCALHOST.`, `x.localhost`, `.local`, `.internal` | 5 | refused by name; real system resolver also answers loopback only for `localhost` (verified) |
| Name resolving to 10.0.0.5, `::1`, 169.254.169.254, NAT64-wrapped 127.0.0.1; name with public + loopback mix; unresolvable | 6 | refused (`address` / `dns`) |
| DNS rebinding, fake resolver (public first, then loopback) | connection uses the checked address; resolver consulted exactly once | pass |
| DNS rebinding, REAL socket (first answer 127.0.0.1 via test-only `allowPrivate`, later answers 10.255.255.1) | fetch succeeds against the local server; `calls === 1`, so the socket never re-resolved to the later answer | pass |
| Rebinding with the private answer FIRST | refused outright | pass |
| Redirects: to metadata, to a name resolving privately, to `file:`, to port 22, to userinfo URL, to hex loopback literal | 6 | refused at hop 1 |
| Redirect chain of 5 followed (6 requests), chain of 6 refused (`too-many-redirects`) | 2 | pass |
| Ports 8080, 22, 8443, 81, 25, 65535 refused; explicit `:80` and default accepted | 7 | pass |
| Schemes `file:` (two forms), `ftp:`, `gopher:`, `data:`, `javascript:`, `ws:`, `dict:`, `ldap:` | 9 | refused |
| Userinfo `u:p@`, `u@`, `pub@127.0.0.1`, `:pw@` | 4 | refused |
| Over-cap: Content-Length 6 MiB (html cap 5 MiB); chunked with no length, 20 MiB offered, refused while streaming in 14 ms; icon 600 KiB over the 512 KiB cap (accepted as an image) | 3 | pass |
| Slow drip (1 byte / 300 ms): 1.5 s limit fires at ~1500 ms; DEFAULT limit fires at 10 007 ms | 2 | pass |
| Compressed response refused; no Cookie/Authorization sent, generic UA, `Accept-Encoding: identity`, Set-Cookie not retained | 2 | pass |

Real-network sanity (not part of the test file): `https://example.com/` 200 in 270 ms through the pinned IPv6 address with SNI and certificate verification; `https://httpbin.org/redirect/3` followed 3 redirects, 200, 501 ms, each hop re-pinned.

### What the EXISTING `classifyAddress` already handled, and the gaps (work items)

Of 52 literals in the matrix the existing `classifyAddress` already classified 46 as non-public (all IPv4 ranges, IPv4-mapped, IPv4-compatible, NAT64 `/96`, multicast, unique-local, link-local, the three metadata addresses, documentation and benchmark ranges). The decimal/octal/hex forms are handled by WHATWG `URL` normalisation before the guard sees them, not by the guard (a bare `classifyAddress('2130706433')` returns `forbidden` only because `isIP` fails, which is safe but means a caller that skips `URL` parsing is still safe). It said `public` for six forms, which `extraClassify` in `safe-fetch.ts` now refuses:

1. 6to4 `2002::/16` (embeds an IPv4 address, e.g. `2002:7f00:1::1` is 127.0.0.1 through a relay) — WORK ITEM: add to the shared guard.
2. Teredo `2001::/32`.
3. Deprecated site-local `fec0::/10`.
4. SIIT `::ffff:0:a.b.c.d` (`::ffff:0:7f00:1`).
5. Discard-only `100::/64`.
6. `64:ff9b:1::/48` local-use NAT64 (refused conservatively).

Other work items for the lifted `net/safe-fetch` module (these are not gaps in the existing guard, they are what the guard does not do because it is a connect-time check, not a fetcher):

- The module needs a fetch-level host-name denylist (`localhost`, `*.localhost`, `*.local`, `*.internal`): defence in depth, the address check already refuses the real resolver's answers.
- `guardedLookup` only throws `DestinationError` with S3 wording ("The S3 endpoint ..."); lift it with a neutral error type and message (the shared module cannot say "S3").
- The pinned address is the first answer. A host with a broken IPv6 route would fail although IPv4 works; production should try the other checked addresses in order (all already vetted).
- `Accept-Encoding: identity` is requested and a compressed reply is refused; a few servers ignore `identity`, so expect some pages to be skipped. If real pages are lost, decompress through `zlib` streams with the cap counted on the decompressed bytes (not built here).
- The `endpoint-guard.ts` classification of private vs forbidden is irrelevant for a fetcher (both refused), the lifted module should expose `isPublicAddress`.
- The allow-private test option exists only so the real-socket pinning proof can run on loopback; the production module must not have it (make the test seam a constructor argument of a separate test factory, not a runtime option).

---

## Proof 2: Readability + a server DOM in a memory-limited worker — PARTIAL (linkedom fails DOMPurify; the pipeline passes with a changed sanitizer decision)

Versions tested: `linkedom` 0.18.15, `jsdom` 31.0.1 (the repo's root devDependency is `^30.1.1`), `@mozilla/readability` 0.6.0, `dompurify` 3.5.1, `turndown` 7.2.5. Files: `pipeline.mjs` (parse, Readability, DOMPurify, Markdown), `precheck.mjs` (linear pre-scan), `extract-worker.mjs` + `bench-one.mjs` + `bench-all.mjs` (worker harness, `bench-results.jsonl` holds the raw numbers), `bench-child.mjs` (the Hub's actual child-process model), `xss.test.mjs`, `md-compare.mjs`, `shim-linkedom-purify.mjs` (failed experiment), `gen-fixtures*.mjs`.

### Install size, bundle size and cold load

| | linkedom tree | jsdom tree | Readability + DOMPurify | turndown |
|---|---|---|---|---|
| `du -sk node_modules` (fresh install of that package alone) | 7 064 KiB, 14 packages, 1 104 files | 22 700 KiB, 28 packages, 1 482 files | 1 861 KiB, 3 packages (DOMPurify 1 649) | 919 KiB (`@mixmark-io/domino` 695) |
| esbuild CJS bundle with Readability (the Hub's bundle format, `esbuild` 0.28.2) | 0.90 MB, runs | 10.7 MB, FAILS at load (`require.resolve("./xhr-sync-worker.js")` is not found); works only if that file sits beside the bundle, which a single-file SEA cannot do | | |
| Cold load of the libraries inside a `worker_threads` Worker (first import in a fresh process) | 139 to 305 ms | 486 to 1 593 ms (varies with disk cache; 0.5 s typical) | | |

### Worker results (`bench-results.jsonl`; each row is a fresh process running one extraction in a `Worker` with `resourceLimits {maxOldGenerationSizeMb: 128|256, maxYoungGenerationSizeMb: 32, stackSizeMb: 4}` and a 25 s parent wall-clock `terminate()`)

Run: `node bench-all.mjs` (or `node bench-one.mjs <linkedom|jsdom> <fixture> <limitMb> <hardMs> [repeat]`). Fixtures are generated by `node gen-fixtures.mjs && node gen-fixtures2.mjs`. "RSS" is the parent process peak working set (`process.resourceUsage().maxRSS`, includes the ~45 MB parent baseline). Times are ms after the cold load. linkedom stops after Readability plus the Markdown walk (no DOMPurify); jsdom is the full Readability, DOMPurify, Markdown chain. Rows h-entities to h-wide-200k were run while another test suite was using the CPU, so their times are inflated (single quiet runs: h-entities linkedom 1.8 s total, jsdom 0.7 s; h-wide-200k linkedom 4.6 s).

| Fixture | Size | linkedom 128 / 256 MB | jsdom 128 / 256 MB |
|---|---|---|---|
| (a) realistic article | 91 KB, 1 432 elements | ok / ok: parse 5, Readability 7, Markdown 1 ms, 244 ms wall, RSS 87 MB, heap 21 MB | ok / ok: parse 27, Readability 18, DOMPurify 20, Markdown 3 ms, 846 ms wall, RSS 148 MB, heap 67 MB |
| large realistic page (the article repeated to 5 MiB, 47 819 elements) | 5.0 MiB | ok / ok: parse 150, Readability 570, Markdown 85 ms, 1.0 s wall, RSS 194 MB | OOM / hard-killed at 25 s (parse 0.75 s, Readability 1.4 s, then DOMPurify alone took 33.8 s in a 1 GiB run: 36.9 s total) |
| (b) pathological 5 MiB (12 000 nested divs, 200k elements) | 5.0 MiB | OOM (0.8 s) / hang, killed at 25 s | OOM (10 s) / OOM (9.7 s) |
| (c) hostile 4.4 MiB (entity-bomb DOCTYPE, 2 MiB attribute, 100k attributes on one tag, 100k entities, 8 000 unclosed formatting tags) | 4.4 MiB | OOM / killed at 25 s | killed / killed at 25 s |
| DOCTYPE billion-laughs internal subset only | 1.7 KB | ok / ok (HTML parsers ignore the internal subset; 5 ms) | ok / ok |
| 2 MiB single attribute value | 2.0 MiB | ok / ok (15 ms) | ok / ok (43 ms) |
| 100 000 attributes on one element | 1.0 MiB | ok / ok (0.18 s parse) | killed at 25 s (both limits) |
| 100k character entities | 2.5 MiB | OOM at 128 / ok at 256 | ok / ok |
| 12 000 nested divs | 133 KB | killed at 25 s / killed | killed / killed |
| 8 000 unclosed formatting elements (adoption agency) | 217 KB | killed at 25 s / killed | killed / killed |
| 200 000 wide elements | 3.3 MiB | OOM / ok but 7.5 s | OOM / OOM |

Clean failure proof: every failure above ended the Worker in one of exactly two ways and the parent was never blocked. (1) `ERR_WORKER_OUT_OF_MEMORY` ("Worker terminated due to reaching memory limit: JS heap out of memory") delivered as the Worker's `error` event in 0.8 to 10 s; (2) a CPU-bound hang that no heap limit stops (15 of 44 rows; the other 9 failing rows were OOM and 20 rows succeeded), which only the parent's wall-clock `worker.terminate()` ended, at 25.0 s plus 14 to 216 ms. Lesson recorded: **a heap limit alone does not protect against CPU hangs (deep nesting, the adoption-agency case, many attributes in jsdom, and GC thrash just under the limit, linkedom pathological at 256 MB), so the wall-clock kill is mandatory**, and the parent stays responsive throughout.

The Hub's real worker model is a child process with `NODE_OPTIONS=--max-old-space-size` and a `taskkill /T` wall-clock kill (`worker-pool.ts`), not `worker_threads`. `bench-child.mjs` over the same pipeline: linkedom pathological at 128 MB exits 134 in 1.07 s with "FATAL ERROR: Reached heap limit Allocation failed" (detected from stderr, as `worker-pool.ts` does); jsdom pathological at 128 MB likewise in 9.8 s; linkedom 12 000-deep nesting in a child with the default stack ends with `RangeError: Maximum call stack size exceeded` after 2.2 s (a `worker_threads` Worker with `stackSizeMb: 4` hung instead, so stack size also matters); the realistic article succeeds in 262 ms at 128 MB.

### The pre-scan that makes the limits cheap (`precheck.mjs`, `node precheck.test.mjs`)

A linear scan of the raw HTML (no DOM, no allocation beyond a stack) refuses a document before a Worker is even started: more than 120 000 tags, nesting deeper than 400, more than 200 attributes in a tag, or a single tag over 1 MiB. Measured on all fixtures: 0.1 to 11 ms (5 MiB in 3.6 ms), it accepts the article (1 432 tags), the 5 MiB realistic page (47 819 tags) and the DOCTYPE bomb and the 100k-entity page, and refuses pathological, hostile, deep nesting, unclosed formatting, 200k wide, big attribute and many attributes. Every one of the 24 failing rows is on a fixture it refuses, except three: jsdom on the 5 MiB realistic page (128 and 256 MB) and linkedom on the 100k-entity page at 128 MB. Limits are calibrated on my fixtures only; real-world pages with 400+ nesting levels or 120 000 elements exist but are far outside "article-like".

### DOMPurify needs jsdom: linkedom FAILS this requirement

`createDOMPurify(linkedomWindow)` yields `isSupported` undefined (linkedom has no `document.implementation.createHTMLDocument`, no `NodeFilter`) and then `sanitize()` returns its input UNCHANGED: `sanitize('<img src=x onerror=alert(1)>')` returns the same string (asserted in `xss.test.mjs`). That is fail-open. A shim experiment (`shim-linkedom-purify.mjs`: add `implementation.createHTMLDocument` and `NodeFilter`) makes `isSupported` true but then dies in `createNodeIterator` (linkedom's version calls `this.createTreeWalker` on the wrong object and ignores the filter). I stopped there: a sanitizer on a patched, unsupported DOM is not a defensible security boundary. The production code must assert `purify.isSupported === true` and never ship a fail-open path.

### Output pipeline and the XSS fixture (`node --test xss.test.mjs`: 67 tests, 67 pass)

- jsdom path: Readability, then DOMPurify with a strict allowlist (`PURIFY_CONFIG` in `pipeline.mjs`: 30 formatting tags, attributes `href src alt title colspan rowspan`, `ALLOWED_URI_REGEXP` http, https, mailto only, no data or aria attributes, `style`, `class`, `id`, `srcset` forbidden, script/style/iframe/form/svg/math/template/noscript/base/meta/link forbidden) then Markdown. 29 hostile vectors (script, inline handlers, `javascript:` plain, entity-encoded, whitespace and tab-split, `data:` html and svg, `vbscript:`, iframe and srcdoc, object/embed, forms, style tag and attribute, svg onload and script, a math/mglyph mXSS vector, a noscript mXSS vector, template, base href, meta refresh, link, srcset, DOM clobbering, data attributes, comment trick, uppercase, NUL byte) all come out clean; script and style CONTENT is dropped and not leaked as text; formatting survives; the end-to-end article fixture (inline `onclick`, a `javascript:` link, an `onerror` image) yields clean HTML and Markdown. One real finding: **DOMPurify lets `<img src="data:image/svg+xml;base64,...">` through despite `ALLOWED_URI_REGEXP`** (its `DATA_URI_TAGS` carve-out); the fixture caught it and `pipeline.mjs` adds an `afterSanitizeAttributes` hook that drops every non-http(s) `src`. That hook is a required work item.
- linkedom path (no DOMPurify): Readability is asked for the live element (`serializer: (el) => el`) and `toMarkdown` walks it. The converter is itself an allowlist: it emits only text and Markdown syntax for known tags, skips script, style, noscript, template, iframe, object, embed, svg, math, forms and media with their content, accepts link and image targets only with http(s) (and mailto for links) after stripping control characters and whitespace (so `jav&#9;ascript:` is dead), escapes `\ ` * _ [ ] < &` in text so text cannot become HTML or an entity, and stops at 150 nested levels. Because the stored artifact is Markdown text and there is no HTML re-serialisation, mutation XSS does not apply by construction. The same 29 vectors all pass on this path too (26 of 29 vectors plus 3 behaviour tests); the one allowed residue is that a NUL-split tag name (`<scr\0ipt>alert(1)</scr\0ipt>`) leaves the inert text `alert(1)`.
- turndown vs hand-written (`md-compare.mjs`): turndown core silently DROPS tables (needs the extra `turndown-plugin-gfm` dependency), pulls its own DOM (`@mixmark-io/domino`, 695 KiB) for string input, and unescapes `<`. The hand-written `toMarkdown` is 70 lines, covers headings, emphasis, strike, code, fenced code, links, images, blockquote, nested lists, tables and breaks, and operates on the DOM we already have. **Recommendation: hand-written** (repo rule: native over libraries unless the logic is genuinely fiddly; here the allowlist makes it small, and the converter doubles as the sanitiser).

### Recommendation (proof 2)

**`linkedom` 0.18.15 + `@mozilla/readability` 0.6.0 + the hand-written allowlist converter**, with the pre-scan, a 256 MB heap limit and a wall-clock kill. Reasons: 3x smaller install (7 MB vs 22.7 MB), 11x smaller bundle that actually bundles for the SEA (0.9 MB vs 10.7 MB and not bundleable as is), 3.5x faster cold load, 3x faster parse and Readability, 1.7x less RSS, 30x faster on a large page (1.0 s vs a hang), and it survives the many-attributes hostile case that kills jsdom. The price is a PLAN CHANGE: PD-190's "Hub-side DOMPurify" cannot be satisfied with linkedom, so either (A, recommended) drop DOMPurify and let the Markdown converter be the sanitiser because the artifact is Markdown text that enters the editor through `markdownToDoc` (no raw HTML node exists in the schema, nothing is rendered as HTML), or (B) take jsdom and the work items below. If any future feature stores or serves sanitised HTML, DOMPurify plus jsdom becomes necessary again.

Work items if jsdom (B) is chosen anyway: an esbuild plugin that stubs `xhr-sync-worker.js`, a cap of about 1 MiB on the HTML given to DOMPurify (it is super-linear: 20 ms for 70 KB, 34 s for 5 MiB), the `data:` hook above, and an `isSupported` assertion. Work items for (A): the pre-scan, the converter's URL rules and depth guard as production code with the 29-vector fixture as a spec, the wall-clock kill, `maxElemsToParse` as a second line (Readability throws before extracting when exceeded).

---

## Proof 3: yt-dlp under the archive sandbox rules (PD-191) — PASS (with 4 plan gaps)

Installed for the spike: `yt-dlp.exe` 2026.12.06 (win_exe, Python 3.14.10) downloaded from the official GitHub release into `bin/` (git-ignored) and verified against the published `SHA2-256SUMS` (`ac8abef2...2df5`); winget was not used. Nothing was written to the real user config. Files: `archive-original.ts` (`archiveOriginal`, `detectVersion`, `hostAllowed`, `scrubbedEnv`, `killTree`, `buildArgs`), `archive-original.test.ts` (16 tests), `stub-ytdlp.mjs` (argv/env observer and misbehaving stand-in), `live-probe.ts` (real network).

Run: `node --no-warnings --experimental-transform-types --test archive-original.test.ts` (16 pass, about 1.5 minutes; the real-binary tests skip if `bin/yt-dlp.exe` is absent) and `node --no-warnings --experimental-transform-types live-probe.ts <abs path of a JS runtime>`.

Every flag the prototype uses was checked against `yt-dlp --help` (2026.12.06): `--ignore-config` (alias `--no-config`), `--no-config-locations`, `--no-plugin-dirs`, `--no-cookies`, `--no-cookies-from-browser`, `--no-playlist`, `--playlist-items`, `--max-downloads`, `--max-filesize`, `--no-mtime`, `--restrict-filenames`, `-P/--paths`, `--socket-timeout`, `--no-exec`, `--no-update`, `--no-remote-components`, `--no-cache-dir`, `--js-runtimes`. `--no-netrc` does NOT exist (there is `--netrc`). `--no-part` exists and was deliberately not used (the `.part` file is what the watcher and the cleanup see).

What `archiveOriginal` does: validates the URL (https only, no userinfo, host exactly or as a subdomain of the closed list: youtube.com, youtu.be, vimeo.com, tiktok.com, instagram.com, x.com, twitter.com, facebook.com, fb.watch, reddit.com, twitch.tv, dailymotion.com, bilibili.com) before touching the disk or spawning; creates a job-owned staging dir with `.home` (HOME, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP, XDG_* all point into it), `out/` and `dl-tmp/`; runs `--version` (accepts only a `YYYY.MM.DD` string, so a wrong executable is refused); spawns with `shell:false`, `windowsHide`, cwd = the staging dir, a scrubbed environment and an argument vector with the NORMALISED URL as one element after `--`; polls `out/` plus `dl-tmp/` every 200 ms against the byte cap (and gives `--max-filesize` as a second line); a wall-clock timer; on either it runs `taskkill /PID <pid> /T /F`; returns the files found (anything left in `dl-tmp` is marked partial), the detected version, exit code, a redacted stderr tail (URLs reduced to their origin), and an outcome (`completed`, `refused`, `timeout`, `size-cap`, `needs-sign-in`, `unsupported`, `failed`).

| Proof | Evidence | Verdict |
|---|---|---|
| Host refusal before spawning | 19 allowed hosts accepted (www and m subdomains, youtu.be, player.vimeo.com, vm.tiktok.com, old.reddit.com, clips.twitch.tv, fb.watch, mobile.twitter.com and so on); 22 refused: `youtube.com.evil.com`, `evilyoutube.com`, `notyoutu.be`, `youtu.be.evil.com`, `youtube.com..evil.com`, `xn--` look-alike, `localhost`, `127.0.0.1`, `169.254.169.254`, `[::1]`, `2130706433`, `youtube.com@evil.com` and `user:pw@` (userinfo), `http:`, `ftp:`, `file:`, `javascript:`, `--exec=calc`, `-o x`, empty. The test asserts that no `.home` directory and no `stub-dump.json` exist afterwards, so nothing was spawned or created | PASS |
| Argument vector, environment, cwd | Observed through the stub: URL (`...&x= --exec "calc.exe" --cookies-from-browser chrome -o /tmp/pwn`) arrives as ONE element, normalised (`%20`), immediately after `--`, which is second to last; no option contains URL text. Environment contains only `APPDATA, HOME, HOMEDRIVE, HOMEPATH, LOCALAPPDATA, LOGONSERVER, PATH, SYSTEMDRIVE, SystemRoot, TEMP, TMP, USERDOMAIN, USERNAME, USERPROFILE, XDG_CACHE_HOME, XDG_CONFIG_HOME, windir` (Windows adds the HOME*, LOGONSERVER, USER* and SYSTEMDRIVE baseline itself, as the Hub's supervisor already notes); `DUDE_HUB_SECRET`, `AWS_SECRET_ACCESS_KEY`, `HTTPS_PROXY`, `NODE_OPTIONS`, `GITHUB_TOKEN`, `COOKIE` set in the parent are absent; HOME/APPDATA/TEMP are inside the staging dir; cwd is the staging dir | PASS |
| Timeout kill of the TREE | Stub: child plus grandchild, timeout 1.5 s fires at 1.5 s, grandchild dead 300 ms later. Real yt-dlp against a local 1 KiB/s server declaring 100 MB: timeout 6 s fires at 7.1 s total (version check plus start), `treeKilled: true`, `tasklist` shows 0 `yt-dlp.exe` processes before and after (the PyInstaller onefile exe is a parent and a child, both gone) | PASS |
| Size-cap kill | Stub flooding 12.8 MiB/s: cap 2 MiB, killed at 3.25 to 4.5 MiB on disk (overshoot is bounded by poll interval times write rate; the 200 ms production poll at disk speed could overshoot by hundreds of MiB on a fast link, which is why `--max-filesize` is the first line for known sizes), tree dead. Real yt-dlp, unknown length (2 MiB per 40 ms), cap 8 MiB: killed at 2.7 s with 12 MiB held, process gone. With `--max-filesize` ON the same unknown-length stream is NOT stopped by yt-dlp itself (it reached 16 MiB before the watcher killed it): **the watcher is load-bearing, `--max-filesize` only works for a declared length** (a declared 500 MB with a 5 MiB cap is refused by yt-dlp in 2.6 s with 0 bytes on disk) | PASS |
| No config or plugin is read | Control = raw yt-dlp (`-v`, none of our flags) with `%APPDATA%\yt-dlp\config` poisoned (`--exec`, `--cookies-from-browser chrome`, `-o poisoned-%(id)s`) and a poisoned plugin: it logs `User config "...\yt-dlp\config"`, attempts the chrome cookie import and EXECUTES the plugin (marker file written). (Its `--exec` marker was not written in my control, a cmd quoting artifact of my config line, not evidence of safety.) With the sandbox's flags and `APPDATA` deliberately forced to the poisoned directory: no `User config`/`Portable config` line, no cookie import, no plugin marker, file named `small.mp4` (template not applied), outcome `completed`. Same for a poisoned `yt-dlp.conf` beside a copy of the exe (`Portable config` loaded in the control, absent in the sandbox). **Finding: `--ignore-config` does NOT stop plugins**: with it alone the poisoned plugin still ran; `--no-plugin-dirs` is load-bearing (arbitrary Python from a plugin directory is code execution) | PASS |
| Version detection | `--version` gives `2026.12.06`; a node.exe given as the path is refused (`version-check-failed`); a missing file gives `unsupported / needs-yt-dlp` with nothing spawned | PASS |
| Hostile URL strings | Local server: `?x= --exec "cmd /c echo pwn> path"`, `#--exec=calc`, `?--exec=cmd`, `&-o=/tmp/x&--cookies-from-browser=chrome`, `%0a--exec=calc`: all just URL text, outcome `completed`, no marker, no config line; only the last argv element contains the text (the filename of the output can contain URL text: `PWN.mp4`, `x_--cookies-from-browser=chrome.mp4`, so `-o %(id)s.%(ext)s` plus `--restrict-filenames` matters and the Hub must not trust file names, it should name the blob by hash) | PASS |
| Real public video | See below | PASS with caveats |

### Live network (`live-probe.ts`; yt-dlp 2026.12.06, this machine's IP, no login, no cookies)

- YouTube, without a JS runtime (the sandbox default, PATH is scrubbed and `--no-remote-components`): `ERROR: Requested format is not available`. `-F` shows only audio-only and video-only formats; the combined mp4 (format 18) appears only with a JS runtime. yt-dlp's own warning: "No supported JavaScript runtime could be found. Only deno is enabled by default".
- YouTube, with `jsRuntimePath` = an absolute `node.exe` (`--js-runtimes node:<path>`; yt-dlp spawns the runtime as a child to run its bundled solver, no remote components needed): the 19 s video (`jNQXAC9IVRw`) completed in 4.6 s, 629 172 bytes; Blender Foundation's CC-BY "Big Buck Bunny" (`YE7VzlLtp-4`, 360p, a 25 MiB cap) completed in 66 s, 25 333 815 bytes; a `watch?v=...&list=RD...` URL downloaded exactly one video; a URL with `&x=%20--exec%20calc` downloaded one video, nothing executed.
- A channel URL (`@YouTube/videos`) with `--no-playlist --playlist-items 1 --max-downloads 1` started exactly one item (a 20.8 MB `.part` in `dl-tmp`, then aborted by the 25 MiB cap logic), never a second. A pure playlist URL could not be tested: the playlist IDs I could recall do not exist ("The playlist does not exist", "This playlist type is unviewable"), so playlist handling is evidenced by the channel tab and the `list=` case only.
- Vimeo public page: `ERROR: [vimeo] ... The web client only works when logged-in`; the prototype maps it to `needs-sign-in` ("not available without signing in" in PD-191's wording). Exit code is 1; no files.
- Exit code note: with `--max-downloads 1` yt-dlp exits **101** ("Maximum number of downloads reached") on a SUCCESSFUL single download. The prototype treats 0 or 101 plus a non-partial file as success; an implementation that checks `exit === 0` would report every success as failure.

### Gaps and risks (plan changes for PD-191)

1. YouTube needs a JS runtime (Deno by default, or Node/Bun/QuickJS through `--js-runtimes`) and, for anything better than the single combined 240p to 360p format, `ffmpeg`. PD-191 mentions neither. Add owner-set paths for both in Hub settings (the sandbox hides PATH), show "needs a JavaScript runtime" as an item state, and record that YouTube quality without ffmpeg is capped at the progressive format. `--remote-components` stays refused (fetching and running code from GitHub; the auto-mode classifier also blocked my attempt to try it).
2. `--ignore-config` is not enough: `--no-plugin-dirs` must be in the fixed argument list (proved load-bearing) and a spec must assert both flags.
3. The byte cap must be the watcher: `--max-filesize` does nothing for unknown-length streams (proved). PD-191's wording "writes into a job-owned staging directory under a size cap" holds only with the watcher over the staging directory including yt-dlp's `temp` path (`-P temp:`); the PyInstaller unpack directory (about 20 MB, under the process TEMP) must NOT be counted (counting the whole job dir tripped the cap with 0 downloaded bytes, caught by the first run).
4. yt-dlp's own network traffic is outside the SSRF fetcher (as PD-191 already states) and also reaches third-party hosts the platform redirects to (CDNs); the host list only constrains the entry URL. A pre-resolution check of the entry host (reuse `safe-fetch` `isPublicAddress`) is cheap and is not in the prototype.
5. Windows only was tested. `killTree` uses `taskkill /T /F`; on Linux it signals the process group and that needs `detached: true` plus `-pid`, which the prototype does not set (a work item for the Docker Hub).
6. Not proved: behaviour under a real login wall on Instagram/TikTok/X/Facebook (not tried), ffmpeg merge paths, disk-full handling, and the staging directory cleanup (the prototype leaves the directory to the caller).

---

## Proof 4: Markdown to Yjs to Markdown, and the minimal-diff forward apply (PD-195) — PASS for the round trip and the apply; PARTIAL for the 3 MiB ceiling; 5 exporter/dialect gaps recorded

Libraries: `markdown-it` 15.0.3 (already in the repo lockfile through `@dude/tool-engine`, so no new dependency), `yjs` 13.6.33, and the repo's OWN code imported by relative path, unmodified: `noteToMarkdown` (`packages/savesphere-doc`), the real Tiptap extension set (`createSaveSphereExtensions`, run headless with `getSchema` plus `yXmlFragmentToProseMirrorRootNode(...).check()` from `@tiptap/y-tiptap`), `parseWikilinks`, `isBlockId`, `textHunks` and `mergeText3` (`packages/sync/src/text-merge.ts`). Files: `md-doc.ts` (parser, IR, Y builder with chunked inserts, Y reader), `md-apply.ts` (`applyMarkdownEdit`, `mirrorIncoming`), `validate-schema.ts`, `md-doc.test.ts` (33 tests), `corpus/*.md` (8 files) and `corpus-gaps/task-nesting.md`, `size-analysis.ts` (+ `size-analysis.out`), `proof4-metrics.json` (written by the test run).

Run:

```
cd docs/delivery/spikes/ss3/hub
node --no-warnings --experimental-transform-types --import ./register.mjs --test md-doc.test.ts     # tests 33, pass 33, about 7 s
node --no-warnings --experimental-transform-types --import ./register.mjs size-analysis.ts
```

### What the parser maps (the real schema: paragraph, heading, blockquote, bulletList, orderedList, listItem, taskList, taskItem, codeBlock, horizontalRule, hardBreak, table, tableRow, tableCell, tableHeader, wikilink, mathBlock; marks link, bold, code, italic, strike, underline)

markdown-it with `html: false`, `linkify: false`, plus two custom rules (`[[wikilink]]` through the repo's `parseWikilinks`, `$$` math blocks). The block-ID dialect of the exporter is read back: a trailing ` ^id` on paragraphs, headings and list items, and a `^id` line after a fenced code or `$$` block. Task lists only when EVERY item is a task (otherwise a bullet list, as `[ ]` text). A javascript:, data: or vbscript: destination never becomes a link mark (markdown-it refuses `javascript:`; the parser's own `safeHref` allows only http, https, mailto, tel and relative). Front matter (`---` ... `---` or `...`, with BOM and CRLF handled) is stripped and returned separately (`frontMatter`), and an unclosed `---` is body text.

### (a) Fixpoint, (b) editor schema, whole corpus — PASS

| Corpus file | Covers | Fixpoint after one pass (md1 equals md2 equals md3, block IDs stable) | Valid in the editor schema |
|---|---|---|---|
| 01-headings | h1 to h6, marks inside a heading, setext | pass | pass |
| 02-inline | bold, italic, code, strike, nested marks, code excluding marks, escapes, mailto and relative links, wikilinks with block and label | pass | pass |
| 03-lists | nested bullet, nested and offset ordered, task list, list item with two paragraphs and a fenced block, ordered inside bullet | pass | pass |
| 04-blocks | blockquote (nested, with a list), fenced code with a language and with a longer inner fence, tilde fence, indented code, hr (`---` and `***`), `$$` math | pass | pass |
| 05-tables-images | tables with alignment, escaped pipes, empty cells; images and attachment refs; a hostile `javascript:` link and image | pass | pass |
| 06-breaks-unicode | `\` hard break, two-space hard break, soft wrap, accents, CJK, Arabic, Cyrillic, combining marks, emoji, ZWJ sequence, flag, skin tone, surrogate pairs, zero-width and NBSP | pass | pass |
| 07-frontmatter | front matter plus an hr in the body; also CRLF and BOM variants | pass, front matter returned separately and absent from the doc | pass |
| 08-block-ids | `^id` on a heading, paragraph, list item, after code and after math; wikilink to a block | pass | pass |
| 3 MiB document (below) | generated | pass | pass (75 to 154 ms) |

What "one normalisation pass" changes (asserted in tests, so they are recorded behaviour, not accidents): setext headings become ATX; `*` and `+` bullets become `-`; `~~~` fences and indented code become backtick fences; soft line breaks inside a paragraph become single spaces (a hard-wrapped paragraph is rewrapped to one line); two-space hard breaks become `\`-newline; every block gets a ` ^id`; non-ASCII link destinations are percent-encoded; table alignment colons and an image title are dropped; `*` text is escaped.

### (c) Large documents — chunked writes PASS; the 4 MiB state ceiling does NOT hold for a 3 MiB structured document

Writes: bulk inserts go through `insertBlocksChunked` (budget 48 KiB per transaction, an estimate of the encoded size, so the real updates stay under the 64 KiB rule; a block over the budget, such as a 700 KiB paragraph or a 400 KiB code block, is created as an empty shell and filled in budget-sized chunks, each its own transaction). Measured per update on a 3.2 MB document of 3 545 blocks that contains a 700 KiB paragraph and a 400 KiB code block: 98 updates, **largest 52 510 bytes (limit 64 KiB; PD-161 per-update ceiling 256 KiB)**, median 51 100 bytes. A 400-block bulk insert through `applyMarkdownEdit`: 14 updates, largest 56 731 bytes.

| Document | Source | Blocks | Encoded state | State / source | Build | Render to Markdown | Re-parse | Schema check | Replay into a fresh doc |
|---|---|---|---|---|---|---|---|---|---|
| 200 KiB realistic | 205 276 B | 347 | 306 414 B | 1.49 | 17 ms | | | | |
| 2.4 MiB structured, about 2% formatted words (`doc24`) | 2 375 469 B | 2 139 | 3 125 819 B (74.5% of 4 MiB) | 1.32 | | | | | |
| **3.2 MB structured, about 2% formatted words (`bigDoc`)** | 3 212 034 B | 3 545 | **4 381 297 B (104.5% of 4 MiB: over)** | 1.36 | 229 to 623 ms | 50 to 159 ms | 368 to 594 ms | 75 to 154 ms | 118 to 276 ms |
| 3.3 MB, 13% of words formatted (`bigDocMarkDense`) | 3 310 669 B | | **6 648 514 B (over)** | 2.01 | 0.5 to 1.7 s | | | | |

Timings are ranges over several runs on a busy machine (the machine was also running other work). The numbers that matter are in `size-analysis.out` (single plain 3.0 MiB paragraph: 3 077 867 B, ratio 1.00; same text in 820 paragraphs: 1.02; same text with 13% bold words: 6.7 MB, ratio 2.02; one 3 MiB code block: 1.00; 12 288 tiny 40-word paragraphs: 3.87 MB, ratio 1.25; 3 MiB of CJK and emoji text: ratio 1.03 on UTF-8 bytes):

- **Plain prose costs about 1.0 byte of state per source byte.** Structure costs per block (the `blockId` attribute, node names and the Yjs item headers: about 1.25x for very short paragraphs) and **formatting costs about 50 bytes per formatted run** (two Yjs format items with their keys and values; a link carries its URL). A 3 MiB structured document at ordinary mark density encodes to about 1.32 to 1.36 times its source, so **the largest source that fits 4 MiB is about 3.0 MiB for 2% formatted words and about 2.0 MiB for mark-dense text**. The PD-161 ceiling (4 MiB state) is therefore reached before a "3 MiB document". It is not a bug in the prototype; the encoded size is what Yjs makes of the editor's node and mark model.
- **Yjs quadratic cost, found and fixed in the prototype:** `Y.Text.insert` walks the item list from the start on every call (no search markers on text), so inserting a paragraph of tens of thousands of formatted runs run by run is quadratic. The first version took 37 s to build the 3.2 MB document and a single 3 MiB paragraph with 13% bold words had not finished after 280 s (the run was cut off). Writing each chunk with ONE `applyDelta` call (it walks once, then inserts sequentially) brought the same builds to 0.6 s and 1.1 s. Any production bulk writer must do this; it is the difference between a clipped long article saving and a hung Hub.
- Replaying the full state into a fresh doc takes 118 to 276 ms for the 3.2 MB document, so a Hub restart or a client's first sync is not the bottleneck.

### (d) `applyMarkdownEdit(ydoc, oldMarkdown, newMarkdown)` — PASS

Algorithm (`md-apply.ts`): the live doc is read back into the IR, the new Markdown is parsed to the IR, and `syncChildren` recurses over the block tree. Per level: invisible (empty) paragraphs are excluded; blocks are aligned by a canonical content key (prefix and suffix trim, then an LCS table, capped at 4 000 000 cells, beyond which the changed middle is one replacement); inside each gap blocks of the same type and similar words (Jaccard 0.3, or the only pair in the gap) are paired as MODIFIED, identical content found in a deletion and an insertion is a MOVE, the rest is deleted or inserted. A modified text block keeps its `Y.XmlElement`: attributes are updated, the text is edited with the multi-hunk `textHunks` diff on the single `Y.XmlText`, then marks are reconciled with `text.format` (a wikilink or hard break in the block falls back to replacing the inline children, which still keeps the block element and its ID). Containers (lists, items, quotes, tables) recurse. A type change (paragraph to heading) is delete plus insert INHERITING the old blockId. Inserted blocks use the `^id` the file carried only when it is free, otherwise a fresh ID. Modifications and deletions happen first, insertions last through Yjs relative positions captured up front, all in one transaction with origin `savesphere:markdown-apply` (large inserts in 64 KiB-bounded transactions).

| Required test | Result |
|---|---|
| Edit one paragraph in a 500-block doc | report: 499 unchanged, 1 modified, 0 inserted/deleted; **all 500 block IDs unchanged and in order, and all 500 `Y.XmlElement` objects identical (`===`)**; ONE update of **76 bytes**, 15 to 22 ms (the naive delete-all-and-reinsert of the same edit emits one update of 166 435 bytes, 2 190 times larger, and replaces every element) |
| Same edit on the 2.4 MiB, 2 139-block document | 1 modified; every element identical; update 37 bytes; 180 ms (the cost is reading the doc and parsing twice, linear in the document) |
| Insert a block | 1 inserted; the 500 existing blocks keep IDs and element identity; the new block gets a fresh ID |
| Delete a block | 1 deleted; the other 499 keep IDs and elements |
| Move a block (10 to 400 positions) | recorded: **delete plus insert, blockId kept** (report: moved 1, deleted 1, inserted 1); the moved block gets a NEW element, the other 499 keep theirs. Yjs 13 has no move, so a concurrent edit that another replica makes to the moved block's OLD element is lost |
| Concurrent: A takes the minimal-diff apply (edit in paragraph 101, delete paragraph 201), B edits paragraph 301 and the END of paragraph 101 directly, then merge both ways | both replicas converge; **all three edits survive** (A's start-of-paragraph edit and B's tail edit in the same paragraph, B's other-paragraph edit), A's deletion applied, **499 blocks, IDs unique, valid in the editor schema**. Contrast: with the naive rebuild A silently LOSES B's edit (it lived on a deleted element) and when both sides rebuild the document doubles to **999 blocks** |
| `mergeText3` feeding the apply (`mirrorIncoming`: base = last written file, ours = the doc's Markdown, theirs = the file on disk) | live edit, file edit in another paragraph, a tail edit in the SAME paragraph, a deleted block and a new block all merge; apply reports 1 deleted, 1 inserted, 2 modified, 497 unchanged; the doc renders the merged text; 499 of the 500 elements keep identity, all kept IDs survive |
| `mergeText3` with an OVERLAPPING edit (both sides replace the same word) | no conflict marker, converges, but **both replacements are kept side by side** (that is `mergeText3`'s documented rule for insertions at one position); the doc matches the merged text |
| No-op apply | zero transactions, zero updates |
| Mark reconciliation | six text edits that add, remove and move bold, link, code, strike and italic runs: the element and the ID are kept every time and the result equals the target |
| Wikilink and hard break paragraph | edited in place (inline children replaced), element and ID kept |
| Type and level change | heading level edited in place; paragraph to heading replaces the element and keeps the ID |
| Fuzz | 280 random mutations over every corpus file (delete, insert, swap, move, duplicate, edit a word, append): after every apply the live doc equals the target Markdown block for block, validates in the editor schema, and top-level IDs stay unique |

### Gaps and risks found by proof 4 (plan changes)

1. **State ceiling (PD-161).** A 3 MiB document does not fit in 4 MiB of state (see (c)). Decide one of: define "document size" as Markdown source of at most 2.5 MiB (about 3.3 MiB of state at structure and mark density seen here), raise the state ceiling to 8 MiB, or refuse a capture and import above a limit measured in encoded bytes. The Hub should measure encoded state, not source bytes, because CJK text costs 1.0 byte per UTF-8 byte but formatting costs 50 bytes per run.
2. **Exporter bug, nested task lists (`packages/savesphere-doc/src/markdown.ts`, `renderList`).** A task item's children are indented by the width of `- [ ] ` (6 spaces); CommonMark (markdown-it, GitHub) needs 2, so a list nested under a task item and a second paragraph in a task item come back as paragraph text. Reproduced in `corpus-gaps/task-nesting.md` and a test; indenting task children by 2 makes the same text a fixpoint. Fix before PD-195's round trip ships.
3. **Exporter data loss on write-back, none of which is a parser problem:** table column alignment and an image title are dropped; two adjacent bullet lists are written with no separator and re-import as ONE list (verified: `bulletList:2` from two lists); soft breaks become spaces; a mixed list of tasks and plain items re-imports as a plain list with `[ ]` text. The mirror writer should keep a per-note raw front-matter blob (the doc has no front-matter field; the parser returns it separately) and re-emit it on every write.
4. **No image node in the editor schema.** Images in clipped articles, attachment references and pasted Markdown can only become a link with the alt text. PD-131/PD-130 wording about inline images needs either a new `image` node (a schema change touching every client) or an explicit "images are links" decision.
5. **Dialect hazard: a trailing ` ^word` in ordinary text is consumed as a block ID** (a paragraph ending `... caret word ^notanid` loses that text and the doc gets the ID `notanid`). Honour the suffix only when reading the mirror file the Hub itself wrote or an explicit DUDE-format import, never for clipboard, clipper or third-party Markdown (the prototype has a `blockIdSuffix` switch for this).
6. **Overlapping edits fuse instead of conflicting.** `mergeText3` keeps both sides' insertions at one position, so two people (or the file and the app) editing the same word get both replacements concatenated. PD-195 says an unmergeable change writes a conflict file; the Hub must detect "the same block changed on both sides since the last write" (compare block keys of base, ours and theirs) BEFORE calling `mergeText3`, and write the conflict file in that case. Edits to different blocks, or to different words far apart in one block, merge cleanly (tested).
7. **A move is delete plus insert**, so IDs survive but a concurrent edit to the moved block is lost. Acceptable for external-editor round trips (rare), and the report counts `moved` so the audit event can say so.
8. **Bulk writes must use `applyDelta`** (above), and a single block over 64 KiB needs the shell-and-fill path (`insertBlocksChunked`).
9. Not measured: a real Tiptap editor view bound through `y-tiptap` to a doc written by this code (only the headless schema `check()` and the repo's own exporter were used, which cover structure but not the view), and the mirror write path in Electron main.
