# 32-SS4 ink spike, part A (platform-independent half): results

Date: 2026-12-10. Host: Windows 11, Node v24.21.0, 24 cores, Docker 29.6.2. Spike folder: `docs/delivery/spikes/ss4/ink/` (own `package.json`, `node_modules/`, `out/` and the cloned C++ sources are git-ignored; nothing outside this folder was changed, nothing committed, no root `npm install`, no global install; the only large download was the `emscripten/emsdk` Docker image).

Part B (Android: `InProgressStrokesView` wet layer, S25 Ultra, Android renders) is **not** part of this file. Everything that needs the Android library or the device is marked PENDING.

## Summary and verdicts

| # | Proof | Verdict | Headline numbers |
|---|---|---|---|
| 1 | Stroke fixtures | PASS | 1,525-stroke dense A4 page (53,091 points at 240 Hz); 20-page note (31,371 strokes, 1,072,163 points); highlighter page; 40 and 240 and 150 shape sets; heavy-hand page |
| 2 | Codec (PD-219) | PASS with plan change | **2.89 B/point, 153 KB per dense page** at 1/32 unit (varint as written in PD-219: 5.7 B/point, 300 KB); max error 0.0155 unit = 0.047 device px at 3x; 7 round-trip tests |
| 2b | Heavy note against the PD-161 ceiling | **FAIL as stated (103 %)**, PASS with the limits below | 20 dense pages = **4.12 MiB** of Yjs state (ceiling 4 MiB); one dense page = 211,530 B (5.0 %); the ceiling is reached at 19.4 dense pages |
| 3 | Yjs store and merge | PASS | 12 store tests (one of them 25 randomised three-replica runs) converge; erase wins over move, recolour and partial erase in every order; GC frees erased binary (-41 % state after erasing 50 %) |
| 3b | PD-161 update limits | PASS with chunking rules | one stroke 140 B (longest fixture stroke 314 B); lasso move of 500 strokes 13.9 KB (32 KB for a general matrix); no operation near 256 KiB when chunked at 500 strokes |
| 4a | C++ stroke core (`google/ink`) to WASM | **PASS (feasible, small)** | Apache-2.0; plain CMake + Abseil + libtess2, no Bazel; 83 source files; builds in 45 s; **474 KB wasm (162 KB brotli)**, 431 KB with `-Oz -flto`; 0.2 ms per stroke, 170 to 285 ms per dense page |
| 4b | TypeScript port of the stock brushes | PASS against the WASM reference; **vs Android PENDING part B** | 3.8 KB minified (1.9 KB gzip); 30 ms per dense page tessellation; 0.29 % mismatched pixels and 1.5 % ink-mass difference against the WASM core on the dense page |
| 5 | Shape fitting | PASS on synthetic strokes, **real hands OWED-LIVE-PASS** | 99.5 % hit rate (eval) and 99.2 % (held-out), 0 of 65 freehand distractors snapped, about 12 ms per stroke |

**Renderer recommendation (PD-220): ship the TypeScript port as the one dry renderer everywhere; keep the WASM build as the reference oracle in tests (and as the fallback).** Part B decides the final word, because the claim "identical to Android" can only be checked against Android renders. Reasons are in section 4.

### Plan changes this spike asks for

1. **PD-219 codec.** Replace "delta-encoded and varint-packed" with the measured codec: positions quantized to **1/32 unit**, delta-of-delta prediction, and **Golomb-Rice bit-packed residual columns** (x, y, time, pressure, tilt, orientation). Varint bytes cannot go below 1 byte per channel (6 bytes per point); Rice coding reaches 2.9. The codec stays versioned (byte 0) and self-describing (byte 1 holds the quantization and mode bits), so 1/64 can be chosen later at a +9 % cost.
2. **PD-219 entry layout.** Keep a nested `Y.Map` per stroke (`d` = immutable header + points blob, `c` = colour, `x` = transform), not a flat blob: +9 B per stroke over a bare `Uint8Array` value, in exchange for field-level merge (a move and a recolour of one stroke both survive) and "writes to an erased stroke are no-ops" by construction.
3. **PD-219 / PD-161 limits** (recommended, section 3): **4,000 strokes per container** and **3 MiB of encoded ink per note** (of the 4 MiB state ceiling, leaving 1 MiB for text), plus the per-transaction chunk rules (500 strokes for lasso writes, 400 for paste/import, a stroke is split at 12,000 points).
4. **PD-220.** State the renderer choice as: TS port primary, C++ WASM as test oracle; the visual-diff threshold below (mismatch ratio at most 5 % and ink-mass difference at most 5 %) is proposed for part B.
5. **PD-219 GC.** The claim "a Yjs deletion frees the stroke's binary content" is confirmed **only with `gc: true`** (the default). No `gc: false` exists in the repo; keep it that way for every ink-carrying `Y.Doc` (Hub, desktop, Android bundle).
6. **Android CSP.** `apps/mobile/assets/savesphere-editor/index.html` has `script-src 'sha256-...'` and no `'wasm-unsafe-eval'`. Shipping the WASM build there needs that token plus the wasm bytes inlined (about 630 KB as base64). The TS port needs neither. (The Hub's CSP already has `'wasm-unsafe-eval'`.)

## Versions

| Item | Version |
|---|---|
| Node / npm | v24.21.0 / 11.19.0 |
| yjs / lib0 | 13.6.33 (same as the repo) / 0.2.120 |
| vitest | 4.1.12 (spike-local; `npx` from this folder failed once because another workspace folder, `apps/mobile-ss4pdf`, collides with `apps/mobile` in the root workspace, so the spike runs `node node_modules/vitest/vitest.mjs`) |
| @resvg/resvg-js / pixelmatch / pngjs | 2.6.2 / 7.2.0 / 7.0.0 |
| Hershey font data | `hersheytext` 1.1.0 (MIT wrapper) of the Hershey "Cursive" single-stroke font; vendored subset `font/hershey-cursive.json` |
| `google/ink` | commit `cee9a3d565ea8b002c82a1111c4a7c3d8305ed08` (2026-12-10, `MODULE.bazel` version 1.1.0); tags `jetpack-1.0.0` (commit 994e034c, 2025-11-03) and `jetpack-1.1.0-alpha03` exist |
| Abseil / libtess2 | HEAD `1e3b29b42eca703f67d6b483b644f8d6cab77c08` / `8dbd6483e920311a58c9af10a10beb278efebc36` |
| Emscripten | `emscripten/emsdk:latest`, emcc 7.0.4, CMake 3.28.3 |

Licence of the vendored font: the Hershey fonts are **not** public domain; they are freely usable "for any purpose, commercial or otherwise" provided the acknowledgements are distributed with the data and the data is not converted to the NTIS format. `font/HERSHEY-NOTICE.txt` carries the required notice. Fixtures are test data only and are not shipped.

## 1. Stroke fixtures

Generator: `node gen-fixtures.mjs [--big]` (seeded, deterministic). Code: `src/pen-sim.ts` (pen model), `src/text-gen.ts` (Hershey layout), `src/shapes-gen.ts`.

**Pen model.** Each Hershey pen-down segment (or shape path) is smoothed with Catmull-Rom, then driven by a velocity profile (mean about 340 px/s, accelerating in and out over the first and last 10 px, slower in tight curves by the 1/3 power law). It is sampled every 4.17 ms with 1.5 % interval jitter and integer-millisecond timestamps (as Android delivers them), so the mean interval is 4.1 ms and the median step 0.83 px. Per sample: tremor (0.3 px, correlated), digitizer jitter (sigma 0.07 px), pressure (ramp in over up to 40 ms and out, correlated noise, slight speed coupling, quantized to the S Pen's 4096 levels), tilt (0.7 rad plus slow drift) and orientation (3.9 rad plus drift). Writer variation: per-word scale 0.94 to 1.06, slant, baseline drift, per-glyph jitter, pauses between strokes, words and lines.

| Fixture | Content | Strokes | Points | JSON size | Committed |
|---|---|---|---|---|---|
| `dense-page.json` | A4-ish 794 x 1123 px, 25 lines, about 1,500 characters | 1,525 | 53,091 | 2.18 MB | yes |
| `highlighter.json` | 14 lines of text, 9 highlighter swipes (size 16, `#ffe60066`), one overlapping back-and-forth swipe, 3 red marker underlines | 683 | 31,554 | 1.27 MB | yes |
| `heavy-hand.json` | 10 lines at mean pressure 0.86 so the pressure pen behaviours are exercised (44 % of samples above 0.8) | 425 | 14,195 | 0.58 MB | yes |
| `shapes.json` | 40 hand-drawn shapes, 8 per class (line, rectangle, ellipse, triangle, arrow) | 40 | 9,601 | 0.37 MB | yes |
| `shapes-eval.json` | 40 per class plus 40 freehand distractors (sine, spiral, scribble, pentagon, hexagon, arc, zigzag, star) | 240 | 69,996 | 2.79 MB | no (regenerable) |
| `shapes-val.json` | held-out set, seed 555: 25 per class plus 25 distractors | 150 | 45,459 | 1.81 MB | no |
| `big-note20.json` | 20 dense pages (`page` 0 to 19), the PD-217 "20-page heavy note" | 31,371 | 1,072,163 | 44.2 MB | no (`--big`, or generated on demand by the loaders) |

Limits of the fixtures: they are synthetic. Hershey letters are separate segments (one stroke per glyph segment, 1,525 per page), more strokes than a cursive writer would produce (an estimate of 300 to 800 per page, not measured), so stroke-count numbers are on the pessimistic side. Point density, speed, pressure and timing are plausible but not recorded from a real S Pen; a real capture from the owner's S25 Ultra is **OWED-LIVE-PASS** and would also replace the shape-fit calibration.

## 2. Codec (PD-219)

Code: `src/codec.ts`; tests `codec.test.ts` (7 tests, all passing); measurements `node measure-codec.mjs` (`results/codec-measure.json`).

Format (version 1): byte 0 version, byte 1 options (bits 0 to 3 fraction bits Q, bit 4 delta-of-delta, bit 5 columnar, bit 6 zero-run-length, bit 7 Rice), varint count, absolute first point (zigzag varints for x and y, one byte each for pressure, tilt, orientation), then residual columns. Positions are quantized first and the residual is taken between quantized values, so the error never accumulates. Pressure, tilt and orientation are 8-bit (tilt over 0 to PI/2, orientation over 0 to 2 PI, wrapping delta). Time is an integer-millisecond offset (the time delta minus 4 in the Rice mode). Strokes carry their absolute start time in the metadata.

**Dense page (53,091 points, 1,525 strokes), per configuration** (point blobs only; Yjs overhead in section 3):

| Config | B/point | B/stroke | Bytes per page | vs float32 x6 | Max position error (unit / device px at 3x) |
|---|---|---|---|---|---|
| 1/64, interleaved delta, varint (PD-219 as written) | 6.45 | 224.6 | 342,451 | 27 % | 0.00775 / 0.023 |
| 1/64, interleaved delta-of-delta, varint | 6.18 | 215.2 | 328,187 | 26 % | 0.00775 / 0.023 |
| 1/64, columnar delta-of-delta, zero-run varint | 5.68 | 197.9 | 301,785 | 24 % | 0.00775 / 0.023 |
| 1/16, Rice, delta-of-delta | **2.63** | 91.6 | **139,668** | 11 % | 0.031 / 0.093 |
| **1/32, Rice, delta-of-delta (chosen)** | **2.89** | 100.5 | **153,219** | 12 % | **0.0155 / 0.047** |
| 1/64, Rice, delta-of-delta | 3.14 | 109.2 | 166,536 | 13 % | 0.00775 / 0.023 |
| 1/32, Rice, delta (no prediction) | 3.20 | 111.4 | 169,905 | 13 % | 0.0155 / 0.047 |
| 1/32, Rice, dod, lossy thinning to at least 8 ms between points | 2.15 per original point | 74.9 | 114,179 | 9 % | 0.0155 / 0.047 (on kept points) |

Other fixtures at the chosen 1/32 Rice mode: highlighter page 2.70 B/point (85,251 B), shapes 2.31 B/point (22,211 B; long, slow, smooth strokes). Max errors in every configuration: pressure 0.00196 (half of 1/255), tilt 0.176 degrees, orientation 0.705 degrees, time 0 ms (exact). Encoding the dense page takes 70 ms and decoding 60 ms (Rice, Node, includes the quantization; varint modes about 15 ms).

Findings:

- **Varint cannot beat 1 byte per channel.** Every one of the six channels averages 1.00 B/point as varint (measured per column), so 6 B/point is the floor; zero-run-length helps only tilt and orientation (zero deltas 56 % and 79 %, pressure 12 %), 5.7 B/point.
- **Rice bit-packing halves it** (2.89 B/point) and keeps the codec self-contained (about 5.4 KB minified, no dependency). It costs 4 to 5 times more CPU than the varint modes, which is still 70 ms for a full page, only paid on stroke add and on load.
- **Quantization is nearly free in bytes** (1/16 to 1/64 is a 19 % spread) and 1/32 leaves 0.047 device px of worst-case error on a 3x display. The noise in the fixtures (0.07 px digitizer jitter) is larger than the quantization step, which is the main reason delta-of-delta is only 4 % better than delta with varints (10 % with Rice); a real S Pen reports smoother data, so this gap may grow.
- **Lossy thinning to 120 Hz** saves a further 25 % of bytes, but it changes what the Android pressure pen sees (speed and acceleration inputs); it is a lever, not part of the proposal.
- Re-encoding decoded points yields identical bytes (idempotent), and extreme cases (large and negative coordinates, 60 s gaps, wrapped orientation, pressure 0 and 1, 0 to 2 points) round-trip within the bounds for all 24 option combinations in the tests.

## 3. Yjs store and merge (PD-219, PD-161)

Code: `src/store.ts`; tests `store.test.ts` (12 tests) and the end-to-end test in `render.test.ts`; measurements `node measure-yjs.mjs` (`results/yjs-measure.json`). yjs 13.6.33, `Y.encodeStateAsUpdate` (v1) unless stated; the v2 encoding is only 0.5 to 2 % smaller.

**Store.** One `Y.Map` per container keyed by a 12-character stroke ID; each entry is a nested `Y.Map` with `d` (tool, brush, size, start time and the codec blob, written once), optional `c` (colour, absent means `auto`) and optional `x` (transform: `[e, f]` for a pure translation, else six numbers). Operations: `add`, `addMany`, `erase` (delete key), `partialErase` (delete plus new pieces in one transaction), `transform` (composes with the current transform, writes only `x`), `recolour`. A write to an erased entry is a no-op because the entry is gone.

**Merge tests (all pass, both merge orders compared byte-for-byte on the decoded snapshot):**

- concurrent add and add: both kept; concurrent add of the same ID from two replicas: one winner, no duplicate key;
- erase vs move: erase wins, the other strokes of the selection move; erase vs recolour: no resurrection; recolour vs move: both survive; recolour vs recolour: converges to one value;
- partial erase vs move: the original is gone, the pieces stay at their **untransformed** position (they are new strokes), the rest of the selection moves. This is the documented consequence of PD-219 and the one visible oddity to design around (the lasso of a partly erased stroke moves everything except the pieces);
- two offline replicas with 60 shared strokes, then 20 adds, 10 erases, 15 moves, 10 recolours on one side and 20 adds, 15 erases (5 overlapping), 4 moves on erased and live strokes, 2 partial erases on the other: identical in both orders, exactly the expected ID set (no loss, no duplication);
- 25 randomised runs of three replicas with 60 random operations each (add, erase, move, recolour, partial erase, random partial syncs, final full syncs in random order): all converge, and no erased ID survives;
- each stroke is its own update (one per `transact`), and replaying the updates reversed on a fresh doc yields the same state.

Known semantics, not bugs: two concurrent moves of one stroke are last-writer-wins (not composed); moves sent as a composed transform write the whole matrix.

**State size.**

| Case | Encoded state | Notes |
|---|---|---|
| 1 dense page (1,525 strokes), nested `Y.Map` | **211,530 B** (5.0 % of 4 MiB) | blobs 166,873 B + 29.3 B/stroke overhead; 138.7 B per stroke overall |
| same, `any`-object per key | 207,019 B | 26.3 B/stroke overhead |
| same, bare `Uint8Array` per key | 197,869 B | 20.3 B/stroke overhead |
| 1 dense page after moving every stroke once | 252,640 B | +28 B per stroke; a second move adds only about 5 B per stroke (the transform field is overwritten) |
| 1 dense page after recolouring every stroke | +25,861 B | |
| **20-page note, one container** (31,371 strokes) | **4,318,687 B = 4.119 MiB = 103.0 % of the PD-161 ceiling** | blobs 3,407,443 B; v2 4,295,601 B; build (one transaction per stroke) 192 ms, encode 42 ms, load into a fresh doc 180 ms |
| 20-page note, one container per page | 4,428,329 B = 4.223 MiB = 105.6 % | 32.5 B/stroke overhead |

So the literal 20-page dense heavy note does **not** fit in the 4 MiB state ceiling; 19.4 dense pages do. The fixture is a worst case: 1,525 strokes per page, where a cursive writer would produce fewer (my estimate is 300 to 800; not measured).

**Erasing and garbage collection (the PD-219 claim).** Erase 50 % of the 31,371 strokes of the 20-page note (15,589 deleted, one transaction each):

| | Before | After | Notes |
|---|---|---|---|
| `gc: true` (default) | 4,318,687 B | **2,540,801 B (-41.2 %)** | the erased entries' binary is freed: the nested maps' content became 15,589 `GC` structs and each entry keeps a small tombstone; survivors' blobs are 1,710,441 B; a fresh doc holding only the survivors is 2,164,715 B, so the tombstones cost **24 B per erased stroke** |
| `gc: false` (contrast) | 4,318,687 B | 4,347,734 B (+0.7 %) | nothing is freed |

Erasing 789 strokes of one page in one transaction lowers the whole state by 88,537 B. A Hub-side "squash" into a fresh doc would save a further 15 %, but loses history and offline-merge ability; not recommended as routine.

**Update sizes (PD-161: update at most 256 KiB; PD-217: transactions at most 64 KiB).**

| Operation | Update bytes | vs 64 KiB / 256 KiB |
|---|---|---|
| add one stroke (median, 35 points) | 140 | |
| add the longest fixture stroke (109 points) | 314 | |
| add one 60 s stroke, 14,400 points (random walk) | 47,697 (3.31 B/point) | under 64 KiB; 19,800 points would pass it |
| lasso move 500 strokes, `[1,0,0,1,e,f]` | 13,942 | 21 % of 64 KiB |
| lasso move 500, translate-only `[e,f]` | 9,942 | |
| lasso rotate and scale 500 (general matrix, doubles) | 31,942 | 49 % of 64 KiB |
| recolour 500 | 8,442 | |
| erase 500 consecutive strokes | 7 | delete sets are range-coded |
| random 50 % erase of one page in one transaction (779 strokes) | 1,147 | |
| the same 400 erases one at a time | 400 updates, 6.9 B each | |
| add 100 / 200 / 400 / 800 / 1,600 strokes in one transaction | 14,296 / 27,273 / 53,829 / 109,037 / 219,030 | 478 strokes reach 64 KiB; 1,914 reach 256 KiB |

### Recommended limits (the two PD-219 asks)

1. **Strokes per container: 4,000** (about 2.6 dense pages, about 0.55 MiB of state). It bounds hit-testing, tessellation and the size of any single lasso, and the editor offers "Continue in a new ink block" there. A lasso of 4,000 general-matrix writes would be 256 KB in one update, exactly the PD-161 ceiling.
2. **Encoded ink bytes per note: 3 MiB (3,145,728 B)**, counted as the sum over strokes of (blob bytes + 32 B). That is 14.9 dense pages (22,700 strokes at 138.7 B) and leaves 1 MiB of the 4 MiB state for text, nodes and history headroom. A lighter page (an assumed 600 strokes, about 83 KB) would give about 38 pages. If the owner wants the 20-dense-page note to fit, the alternative is raising the ceiling to 5 MiB for notes that contain ink; this needs a PD-161 amendment.

Chunk rules that keep every update under the limits: write a finished stroke as its own transaction; **split a stroke at 12,000 points** (50 s, at most about 40 KB); chunk lasso transform and recolour writes at **500 strokes per transaction** (at most 32 KB); chunk paste and import at **400 strokes per transaction** (54 KB).

## 4. Renderer (PD-220)

### 4a. The C++ core under `androidx.ink`, compiled to WASM

- **Repository:** `github.com/google/ink` ("Google Ink", C++), default branch; it states it is "the core of the implementation of the Android Jetpack Ink library". Related, not needed: `google/ink-stroke-modeler` (the smoothing library; the stroke modeler is also in-tree in `ink/strokes`).
- **Licence:** Apache-2.0 (LICENSE verified; also Abseil Apache-2.0; libtess2 is the SGI Free Software License B 2.0, MIT-like permissive). Acceptable for DUDE; needs a NOTICE entry.
- **Upstream build system:** Bazel only (`MODULE.bazel`, Bazel 7 or 8). 23 `bazel_dep` entries plus 3 git repositories (Skia, Dawn with a local patch, libtess2); they exist for rendering backends (Skia, Dawn/WebGPU, Metal), storage (protobuf, ICU), toolchains (Rust with the `naga` crate, a Go SDK, LLVM 23, Android NDK, Apple) and tests (googletest, benchmark, fuzztest, riegeli). The upstream tree already has a WASM target (`ink/kmp:ink_kmp_wasm`, Embind, tagged `manual`/`requires_wasm_config`) but it only exposes the geometry module.
- **What the stroke core actually needs:** `ink/types`, `ink/color`, `ink/geometry`, `ink/brush`, `ink/strokes` (83 non-test source files, 25,879 lines of `.cc` and 16,045 of headers) and two third-party libraries, **Abseil and libtess2**. No protobuf, Skia, Dawn or Rust. The core also holds the stock brushes in C++ (`ink/brush/stock_brushes.cc`) at HEAD, but **not** at tag `jetpack-1.0.0` (there they live in Kotlin), so the WASM wrapper must be built from the same version as the Android library.
- **Build that worked (time-boxed, about 30 minutes of work including the image pull, seven container runs counting the `-Oz` variant):** a 30-line `wasm-build/CMakeLists.txt` that globs the five modules (excluding tests, benchmarks, fuzz, matchers, JNI), builds Abseil from source with `add_subdirectory`, adds libtess2's `Source/*.c`, and a 60-line C-ABI wrapper `ink_wasm.cc` (`ink_run`: stock brush kind, size, colour, inputs as float triples, returns triangle mesh and outline polygons). Two fixes were needed: exclude `test_matchers.cc` (gmock) and link `absl::status_builder` and `absl::status_macros` (Ink uses Abseil's status macros; its `MODULE.bazel` pins Abseil 20260526.0 and the spike built Abseil HEAD). `docker run emscripten/emsdk` with `sh wasm-build/build.sh`; no global emsdk. The 83 files plus Abseil compile in **45 s** on 24 cores (79 s with `-Oz -flto`).
- **Size:** `ink_wasm.wasm` **473,780 B** (`-Os`): 201,948 B gzip, **161,204 B brotli**; JS glue 12.8 KB (4.6 KB gzip). With `-Oz -flto`: 430,735 B, 181,915 gzip, 148,162 brotli. The binary is small because Skia, Dawn and protobuf are not linked, and exceptions and the file system are off.
- **Run:** module instantiation 6 ms in Node; per stroke median 0.20 ms, p95 0.43 ms, max 10.5 ms; dense page of 1,525 strokes 170 ms best, 285 ms first run; all 20 pages 6.1 s. Zero failures and no empty outlines on all 1,525 + 683 + 425 + 40 + 240 fixture strokes. Output: 56,131 vertices and 52,523 triangles for the dense page, plus the outline polygon that the spike renders (the mesh is also available).
- **Blockers found:** none for the build. Costs: (1) it is **our** CMake, not upstream's, and upstream makes no interface-stability promise, so each `androidx.ink` upgrade needs a rebuild and a re-diff; (2) async WASM instantiation and a worker or lazy load on every surface; (3) the Android editor WebView's CSP forbids WASM today (see plan change 6); (4) the Docker emscripten image is needed in CI (45 s) or the 474 KB binary is committed.
- Files: `wasm-build/CMakeLists.txt`, `wasm-build/ink_wasm.cc`, `wasm-build/build.sh`, `wasm-build/build-oz.sh`, `wasm-build/run-docker.sh`. To reproduce: clone `google/ink`, `abseil/abseil-cpp` and `memononen/libtess2` (depth 1) into `wasm-build/ink`, `wasm-build/abseil`, `wasm-build/libtess2`, run `build.sh` in the emsdk container, copy `out/ink_wasm.*` to `out/wasm/` (and `ink_wasm.js` to `ink_wasm.cjs`).

### 4b. TypeScript port of the stock brushes

Code: `src/brush-ts.ts` (267 lines), ported from `ink/brush/stock_brushes.cc` (kV1): sliding-window input model (20 ms, upsampling 1/180 s); **marker** (circular tip, constant size); **pressure pen** (size multiplier = end taper 1.0 to 0.75 over the last 3 brush sizes x normalized direction Y 0.45 to 0.65 mapping 1.0 to 1.17 x lateral acceleration -80 to -230 cm/s^2 mapping 1.0 to 1.25 x stylus pressure 0.8 to 1.0 mapping 1.0 to 1.5, each damped 25 to 30 ms); **highlighter** (chisel tip: scale 0.25 x 1.0, ellipse, rotated 150 degrees, swept as a union of convex hulls). It tessellates a stroke to outline polygons (nonzero fill), one polygon per round-tip stroke (left offsets, caps, right offsets, skipping offset points that reverse on tight inner curves) so the SVG stays small. Not ported: prediction fade-out (needs predicted inputs), the highlighter's 10 % opacity bump at the ends, and Ink's mesh and anti-aliasing shader (the spike rasterises outlines with resvg).

Renderers: `src/svg.ts` (SVG assembly, resvg PNG), `render-ts.mjs` (every fixture to `out/ts/*.svg|png`, and with `--wasm` the C++ core to `out/wasm/`), `diff.mjs` (pixelmatch; see the header comment for the metric), `ablation.mjs`.

**Time per page** (Node, best of 3, PNG 794 x 1123 at 1x, resvg):

| Page | Engine | Tessellate | Build SVG | Rasterise | Total | SVG size |
|---|---|---|---|---|---|---|
| dense page (1,525 strokes) | TS | **30.7 ms** | 38.8 ms | 173.6 ms | 243 ms | 1.68 MB (120,068 outline vertices) |
| dense page | WASM | 284 ms | 19.5 ms | 159.7 ms | 463 ms | 0.83 MB (56,131 vertices) |
| highlighter page | TS / WASM | 30.3 / 159 ms | 29.1 / 10 ms | 154 / 138 ms | 213 / 307 ms | |
| heavy-hand page | TS / WASM | 7.3 / 57.9 ms | | | 141 / 178 ms | |
| shapes | TS / WASM | 3.0 / 34.6 ms | | | 139 / 170 ms | |
| 20-page note, all strokes | TS / WASM | 559 / 6,052 ms (28 / 303 ms per page) | | | | |

TS tessellation is 5 to 10 times faster than the WASM core, about 25 microseconds per stroke; either is far below a frame for the strokes in view. Rasterising dominates and is the resvg cost, not ours (the app draws to a canvas).

**Parity of the TS port against the C++ core (same code Android runs, at HEAD):**

| Fixture | Mismatched pixels (pixelmatch, threshold 0.1, AA excluded) | Ink pixels (union) | Mismatch ratio | Ink-mass difference |
|---|---|---|---|---|
| dense page | 381 | 130,481 | 0.29 % | 1.45 % |
| highlighter | 205 | 100,326 | 0.20 % | 1.39 % |
| shapes | 30 | 34,906 | 0.09 % | 0.65 % |
| heavy-hand (pressure behaviours active) | 134 | 51,115 | 0.26 % | 2.02 % |
| note, page 0 | 407 | 135,709 | 0.30 % | 1.50 % |

The diff is sensitive, not lax: the ablation (`ablation.mjs`) against the same reference gives a mismatch ratio of 0.26 % and ink-mass difference 2.0 % for the full port on the heavy-hand page, **0.54 % and 6.9 % with the lateral-acceleration sign flipped** (which is how the sign was settled), and **2.7 % and 20.2 % with constant width** (no behaviours). On the dense page the same three give 1.45 %, 5.7 % and 8.5 % ink-mass difference.

**Proposed visual-diff threshold for part B** (`diff.mjs`): mismatch ratio at most 5 % of ink pixels and ink-mass difference at most 5 %, at pixelmatch threshold 0.1, on each of `dense-page`, `highlighter`, `shapes`, `heavy-hand`, `note20-p0`. The port passes it against the C++ core with a factor 2.5 to 17 of headroom. **Android: PENDING part B.** `android-renders/README.md` states what part B must deliver (same names, same pixel size, black on white, the fixture's raw points with `strokeUnitLengthCm = 2.54/96`); `node diff.mjs` then also reports ts-vs-android and wasm-vs-android. Caveat for part B: part B's `androidx.ink` version decides which stock-brush values apply; the WASM reference here is HEAD, the port copies HEAD's constants.

### 4c. Recommendation

| | C++ core in WASM | TypeScript port |
|---|---|---|
| Geometry identical to Android | yes if the same version is built | approximate (0.3 % of pixels differ from the same core; Android parity PENDING) |
| Size shipped | 474 KB wasm (162 KB brotli) + 13 KB glue | 3.8 KB minified (1.9 KB gzip) |
| Speed per dense page | 170 to 285 ms | 30 ms |
| Init | async, worker or lazy | none |
| CSP / platforms | needs `'wasm-unsafe-eval'` (Android editor WebView has none) and inlined bytes; fine in Node/Hub, Electron, browsers | works everywhere, including the Hub SEA and the sandboxed WebView |
| Maintenance | own CMake glob over an upstream with no stability promise; rebuild and re-diff per upgrade; needs the Docker emsdk image | about 270 lines we own; behaviours are constants copied from `stock_brushes.cc`; no upstream tracking beyond re-reading that file |
| Feature reach | all coats, textures, noise, prediction, brush behaviours | the three stock brushes only (all PD-219 needs) |

**Recommendation: the TypeScript port is the dry renderer on every surface; the WASM build is kept (script and CMake, not the binary) as the CI reference oracle for the visual-diff test, and as the documented fallback** if part B shows the port misses the 5 % bar against Android (for example if Android's anti-aliased mesh edges or a different `androidx.ink` version make the TS outline visibly thinner), in which case the wrapper is built from the exact tag of the Android library and shipped with the CSP change. This is a recommendation, not a verdict: **final choice is gated on the part B Android diff.**

## 5. Shape fitting (PD-223)

Code: `src/shape-fit.ts` (475 lines, 7 KB minified), `node eval-shapes.mjs [shapes-eval|shapes-val]`. Least-squares fits: total least squares line (must also be a one-way path), oriented rectangle (angle search 0 to 90 degrees in 3 degree steps then 0.5 degree refinement, edges placed by LSQ), ellipse (Nelder-Mead on the radial residual from four initial rotations), triangle (RDP to three corners, then per-edge TLS refit and intersection), arrow (RDP polyline: one long shaft at the start or end, short wings on both sides at 10 to 70 degrees). Closed shapes must also be covered by the stroke (95th-percentile outline-to-stroke distance); errors are normalised by the bounding-box diagonal; a fit is accepted under its threshold (line 0.015, rectangle 0.02, ellipse 0.01, triangle 0.02, arrow 0.015), the lowest accepted error wins, else the stroke stays freehand. Thresholds were set once from the eval set's error distributions (true classes at most 0.012 apart from one arrow at 0.025; nearest distractor, a hexagon as an ellipse, 0.016) and then checked on the held-out set.

| Set (threshold scale 1.0) | line | rectangle | ellipse | triangle | arrow | Shape hit rate | Wrong shape | Freehand snapped |
|---|---|---|---|---|---|---|---|---|
| eval (tuned on) | 40/40 | 40/40 | 40/40 | 40/40 | 39/40 | **99.5 %** | 0 | 0/40 |
| held-out validation | 25/25 | 25/25 | 25/25 | 25/25 | 24/25 | **99.2 %** | 0 | 0/25 |

Time: 11 to 13 ms per stroke in Node (the Nelder-Mead ellipse and the rectangle search dominate), fine for a 500 ms hold trigger, to be re-measured on the S25 Ultra. Tolerance sweep (eval): scale 0.5 drops to 95.0 % (lines and rectangles missed), 2.0 reaches 100 % but snaps 5 of 40 distractors (pentagons to ellipses), 3.0 snaps 10 of 40. The first version, with a looser ellipse threshold (0.03), snapped 10 of 40 distractors (pentagons and hexagons to ellipses), which is the realistic failure to watch.

Honest limits: the strokes and the thresholds come from the same author and generator, so 99 % is an upper bound; a real hand is sloppier, closes shapes badly and wobbles more. **Real-hand calibration is OWED-LIVE-PASS** (capture 20 shapes per class from the owner and re-run `eval-shapes.mjs`). Open decisions for PD-223: "hold still for 500 ms" is a UI trigger not tested here; undo of a snap, the `shape` hint and re-fitting after a lasso resize are not prototyped.

## What was not done, and why

- **Part B items** (all PENDING): Android renders and the diff against them, `InProgressStrokesView` wet-layer handover, the S25 Ultra, emulator measurements.
- **Electron pen latency** (`desynchronized` canvas, coalesced and predicted events, Windows pen pressure, tilt and twist): needs a real Windows pen; **OWED-LIVE-PASS**, not part of this half.
- **Real S Pen data:** fixtures are simulated, so absolute byte, timing and shape numbers are indicative. The ratios between codec variants and the structural Yjs results (overheads per stroke, GC behaviour, update sizes, merge semantics) do not depend on that.
- **WASM in the browser and the Android WebView:** only Node was run; the WASM build was not loaded in a browser, a worker or the WebView, and no CSP was changed. Only the `jetpack-1.0.0` tag was inspected (no build): it has no C++ stock brushes.
- **Not ported / not measured:** prediction fade-out, highlighter end-opacity bump, anti-aliased mesh rendering on a canvas (the PNGs are resvg's), the Hub-side use of the renderer for exports, memory use, and the Yjs sync of ink between real replicas over the Hub (only in-memory update exchange).
- The `google/ink` clone (25 MB), Abseil (19 MB), libtess2 and the wasm outputs sit in git-ignored folders; `ink-1.0.0/` is the cloned old tag.

## Files

- Entry points: `gen-fixtures.mjs`, `measure-codec.mjs`, `measure-yjs.mjs`, `render-ts.mjs`, `diff.mjs`, `ablation.mjs`, `eval-shapes.mjs`; tests `codec.test.ts`, `store.test.ts`, `render.test.ts` (25 tests, `node node_modules/vitest/vitest.mjs run`, about 3 s).
- Library: `src/` (`codec.ts`, `store.ts`, `brush-ts.ts`, `svg.ts`, `shape-fit.ts`, `pen-sim.ts`, `text-gen.ts`, `shapes-gen.ts`, `wasm-ink.ts`, `fixture.ts`, `rng.ts`, `types.ts`).
- Data: `fixtures/`, `font/`, `results/` (the measurement JSON and four sample PNGs), `android-renders/README.md`, `wasm-build/`.
