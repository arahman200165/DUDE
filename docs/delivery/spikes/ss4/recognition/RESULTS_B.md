# 32-SS4 Milestone 964 part B: Tesseract fallback, PDF page rendering, Samsung Notes vector recovery

Date: 2026-12-10. Spike folder: `docs/delivery/spikes/ss4/recognition/` (same folder and `package.json` as part A; part A is [RESULTS_A.md](RESULTS_A.md)). Nothing outside this folder was modified and nothing was committed. Git-ignored: `node_modules/`, `data/` (traineddata), `bundle-out/` (bundles and SEA executables), `docker/` (container scratch), `pdf-render/`, `samsung/pdfs/`, `samsung/hub-fixtures/`, `samsung/out/`.

## Environment and versions

| Item | Value |
|---|---|
| Host | Windows 11 Pro 26300, Node v24.21.0 (the Hub's SEA base), 24 logical CPUs, other agents were running on the machine, so every timing below is noisy (a Letter page OCR measured 1.0 s to 2.3 s on the same file) |
| `tesseract.js-core` | **7.0.0** (Apache-2.0, published 2025-12-15). Its npm `latest` dist-tag still points at 6.1.2; 7.0.0 is the newest release and is what `tesseract.js` 7.0.0 depends on. Files used: `tesseract-core-simd-lstm.wasm.js` (3.77 MiB of JavaScript with the WebAssembly binary inline, 2.86 MB as `.wasm`) |
| Models | `tessdata_fast` eng (4 113 088 bytes, sha256 `7d4322bd...7170b2`) and `tessdata_best` eng (15 400 601 bytes, sha256 `8280aed0...6ba`), both from `tesseract-ocr/tessdata_fast` and `tessdata_best` `main` (Apache-2.0 LICENSE in each repo) |
| PDF | `pdfjs-dist` **6.5.438** (the Hub's pin), `@napi-rs/canvas` 1.2.1 |
| Build | `esbuild` 0.28.2 with the settings of `scripts/build-hub.mjs` (bundle, `platform: node`, `format: cjs`, `target: node24`) |
| Docker | Docker 29.6.2 (Docker Desktop, WSL2), `node:24-alpine` = Node v24.24.0 on Alpine (musl), user uid 10001, `--memory 512m --memory-swap 512m`; the same base as `apps/hub/Dockerfile` |

How Tesseract is driven: `tess/tess-engine.cjs` uses the core directly (no `tesseract.js` wrapper, no `worker_threads`): load the core module, write `eng.traineddata` into the emscripten in-memory file system, `TessBaseAPI.Init(null, 'eng', OEM LSTM_ONLY)`, `SetImageFile` (Leptonica reads PNG, JPEG, BMP and PNM), `Recognize`, `GetUTF8Text`, `MeanTextConf`. The child process is `tess/tess-worker.cjs`, started by `tess/pool-sim.mjs`, which copies `apps/hub/src/workers/worker-pool.ts`: environment allowlist (`SystemRoot`, `windir`, `TZ`, `LANG`, `LC_ALL`) plus `TEMP`/`TMP`/`TMPDIR` = the per-job scratch directory, `NODE_OPTIONS=--max-old-space-size=N`, `DUDE_INTERNAL_WORKER=1`, scratch directory as the working directory, `windowsHide`, one JSON line per message over stdio, wall-clock kill with `taskkill /T` on Windows, exit on stdin close.

## Verdict table

| # | Proof | Verdict | Key numbers |
|---|---|---|---|
| 1 | Tesseract LSTM runs in a child shaped like the Hub worker pool under a 256 to 512 MB heap cap | **PASS with plan change** | the V8 heap cap does **not** bound it: heap used 13 MB, the WASM memory sits outside it. Measured peak RSS per Letter page at 300 DPI: 184 to 228 MB (one page per child), 196 to 272 MB across 12 pages in one child; 1.0 to 2.3 s per page. A real cap exists: `v8.setFlagsFromString('--wasm-max-mem-pages=N')` before the core loads (tested, below) |
| 2 | Bundles into the Hub SEA | **PASS** | real Node SEA built and run: core `.wasm.js` inlined in the esbuild bundle; model embedded (`loader: binary`), as a SEA asset, or as a file next to the executable, all three recognize the same page (conf 95, 109 words) in 1.3 to 1.6 s |
| 3 | Runs in the Hub Docker base | **PASS** | `node:24-alpine`, uid 10001, 512 MB cgroup: dev layout and the esbuild bundle (`node bundle --internal-worker tess`) both OCR the page; 1.3 to 1.5 s wall, peak RSS 244 to 265 MB |
| 4 | tessdata_fast against tessdata_best | fast chosen | 4.1 against 15.4 MB; 1.04 against 1.95 s per printed Letter page; printed CER 0.0% for both; photographed 24.8% against 25.2%; handwriting proxy 10.0% against 14.4%; strokes-to-PNG 11.0% against 13.6%. `tessdata_best` does not run on the `relaxedsimd-lstm` core (aborts: missing `DotProductSSE`), only on `simd-lstm` and `lstm` |
| 5 | Render PDF pages to 300 DPI images in Node | **PASS** | `pdfjs-dist` 6.5.438 legacy + `@napi-rs/canvas` 1.2.1 renders Letter in 0.36 s (plus 0.37 s PNG encode) at 210 MB peak RSS; A3 (17.4 MP) 0.61 s at 343 MB; a 40 MP cap costs 621 MB. Cap at 25 MP and 10 000 px per side |
| 5b | Canvas-free path for scanned pages | **PASS** | for a page that is one full-page image, `getOperatorList` + `page.objs.get` yields the decoded pixels without any canvas; PNG by `node:zlib` level 1 takes 40 ms; OCR result identical; 119 MB RSS |
| 6 | Samsung Notes vector recovery on the Hub fixture `inkNotePdf()` | **NOT APPLICABLE: the fixture has no vectors** | `inkNotePdf()` is three pages that each draw a 1x1 grey image scaled to 200x200 points: 0 paths, 3 image operators. Recovery correctly returns 0 strokes and the page goes to OCR (which reads nothing: it is a stand-in, not handwriting) |
| 7 | Samsung-like synthetic PDFs: recover strokes, recognize with the Windows ink recognizer | **PASS on synthetic, assumption stated** | 36 PDFs (12 stroke sets x 3 shapes): realistic faces CER 0.7% (filled outlines, ruled template, stroked paths), identical to the 0.4% to 0.7% of the original strokes; ornate stress face 40.7% to 43.0% (the original stroke set is 43.7%); template ruling skipped 26 of 26, page background 1 of 1 |
| 8 | Real Samsung export | **OWED-LIVE-PASS** | no real export was available. `samsung-check.mjs <pdf>` prints counts only |
| 9 | ML Kit Digital Ink on the S25 Ultra | **OWED-LIVE-PASS** | no Play services or device; Google documents about 20 MB per language (below) |
| 10 | Thresholds per class and engine | **PASS** | table at the end |

Net for PD-217: Tesseract in the worker pool, the SEA and the Docker image is proven. Two plan changes follow (the memory cap, and the canvas dependency of page rendering), plus one decision for the owner (which engine is the default OCR). The Samsung proof for "at least one of the owner's real exports" stays open: it needs the owner's file and the one-command check below.

## 1. Tesseract in the worker pool

### Memory and time per page (`node tess/run-tess.mjs --model fast|best`, one fresh child per image, `--max-old-space-size=256`)

| Image | Size | Model | Engine ms | Wall ms (spawn to exit) | Peak RSS MB |
|---|---|---|---|---|---|
| printed Letter 300 DPI (6 fonts) | 2550x3300 | fast | 979 to 1125 | 1.2 s mean | 225 to 229 |
| printed Letter 300 DPI | 2550x3300 | best | 1693 to 2512 | 2.1 s mean | 242 to 244 |
| low-res (150, 100, 72 DPI) | up to 1275x1650 | fast | 396 to 672 | 0.53 s mean | 116 to 140 |
| photographed JPEGs | about 1500x2000 | fast | 590 to 981 | 0.79 s mean | 118 to 150 |
| handwriting images, stroke renders | small | fast | 130 to 415 | 0.3 to 0.7 s | 95 to 114 |
| A3 at 300 DPI (17.4 MP, rendered PDF page) | 3509x4963 | fast | 3123 | 3.4 s | 365 |
| A0 at 161 DPI (40 MP, the cap) | 5320x7520 | fast | 5106 | 5.4 s | 712 |

- **Several pages in one child** (12 Letter pages): RSS 196 MB after page 1, 266 MB after page 4, 272 MB after page 12; the time per page drifted from 1.1 to 1.7 s (the machine was busy). Recycle the child after about 10 pages, or per job as the pool already does.
- **The V8 heap cap is the wrong lever.** `--max-old-space-size=256` and `512` gave the same result and the process used 13 MB of V8 heap: Tesseract's memory is WebAssembly linear memory (ArrayBuffer, outside the heap) plus Leptonica's pixel buffers. `buildWorkerEnv` therefore does not bound this worker; the plan must say so.
- **What does bound it.** `v8.setFlagsFromString('--wasm-max-mem-pages=<MB*16>')` called in the worker before the core is instantiated caps the WASM memory. Measured (`tess/try-wasmcap.mjs`): Letter at 256 MB cap works (225 MB RSS); Letter at 128 MB still reads all 109 words, with Leptonica logging `pixdata_malloc fail` on stderr (it falls back and carries on); A3 at 256 MB degrades but still reads 109 words (298 MB RSS); A0 at 256 MB fails cleanly with `image could not be read` (exit code 0, `ok:false`), A0 at 512 MB works (557 MB RSS). A low cap never crashed the process. The worker must treat `pix... fail` stderr and `ok:false` as "degraded or failed", not as a clean result, and the real protections are the **pixel cap** (below) and the wall-clock kill.
- **Recommended worker class:** `memoryLimitMb` 512 for the OCR kind, a pixel cap of 25 MP per image (peak about 450 MB with the PDF path, see section 3), a 120 s wall-clock timeout (measured worst case at the cap: 5.4 s on a loaded machine), and the WASM cap set to 384 MB.
- **Image decoding is Leptonica's** (PNG, JPEG, BMP, PNM), inside the WASM. The PD-236 header and dimension checks of part A (10 000 px per side, 40 MP, 50 MiB) must run in the Hub before the image reaches this worker, exactly as for the Windows helper.

### Which core
`tesseract.js` 7 picks `relaxedsimd-lstm` on a modern Node. That core runs `tessdata_fast` (int8) but **aborts on `tessdata_best`** with `missing function: _ZN9tesseract13DotProductSSEEPKfS1_i` (the float model needs a kernel the relaxed build lacks). The `simd-lstm` core runs both, at the same speed as `relaxedsimd-lstm` for the fast model (1083 ms against 1099 ms). The spike uses `simd-lstm` (with plain `lstm` as the fallback, 2.2x slower: 2445 ms). WebAssembly SIMD is available on every Node 24 target (x64 and arm64), so the production bundle should include `simd-lstm` only.

### Corpus scores (whole part-A corpus; `node score.mjs results/tess-fast`, `results/tess-best`)

Same samples and the same CER/WER code as part A. Windows column is part A's published figure.

| Class | n | Windows OCR CER / WER / recall | Tesseract fast CER / WER / recall | Tesseract best CER / WER / recall |
|---|---|---|---|---|
| printed 300 DPI | 6 | 0.2% / 1.3% / 99.7% | **0.0% / 0.0% / 100.0%** | 0.0% / 0.2% / 100.0% |
| low-res (150, 100, 72 DPI) | 3 | 0.4% / 1.6% / 98.8% | **0.1% / 0.6% / 100.0%** | 0.1% / 0.6% / 99.7% |
| photographed (all 4) | 4 | 36.2% / 46.2% / 56.4% | **24.8% / 39.1% / 69.8%** | 25.2% / 37.5% / 69.6% |
| handwriting-font images (proxy) | 9 | 41.4% / 56.2% / 45.0% | **10.0% / 28.8% / 72.4%** | 14.4% / 36.8% / 64.4% |
| strokes rendered to PNG then OCR | 12 | 63.7% / 75.0% / 25.9% | **11.0% / 34.2% / 70.6%** | 13.6% / 43.8% / 66.2% |

Per photograph (strict CER; Windows / Tesseract fast / best): mild (3 degrees, light blur, JPEG 70) 1.6 / 2.3 / 1.6; moderate (-5 degrees, perspective, JPEG 55) 25.7 / **4.6** / 5.8; skew 5 degrees 18.5 / **7.1** / 5.1; rough (blur 2, noise 12, JPEG 35) 99.0 / 85.2 / 88.5 (below either engine's capability). Per handwriting font (Tesseract fast): Caveat 1.1 to 3.2%, Indie Flower 2.1 to 3.4%, Homemade Apple (connected cursive) 19.1 to 34.1% (Windows: 30.6%, 9.8%, 83.8%). Strokes rendered to PNG: print `futural` 0.0% (Windows 0.0%), `scripts` 3.3 to 25.5%, `cursive` 7.8 to 22.0%.

These are proxies (part A explains why: font glyphs and Hershey strokes are regular and consistent). They are good for regression gates, not for product claims about real handwriting.

**What this changes.** Tesseract is as accurate as Windows OCR on clean text (both about 0%) and clearly better on everything that is not a clean scan: rotation, perspective, blur and font-drawn handwriting. Windows OCR is about 10x faster (126 ms against 1.2 s per Letter page) and needs no WASM. PD-229 ranks Windows first and Tesseract as the fallback; the numbers do not support that ranking for photographed pages. See "Decision for the owner" at the end.

### Bundling into the SEA (`tess/build-bundle.mjs`, `tess/build-sea.mjs`; the real build is untouched)

`apps/hub`'s `scripts/build-hub.mjs` is an esbuild CJS bundle (13.6 MB today, `pdfjs-dist` already inside it) turned into an SEA by `scripts/build-hub-sea.mjs` (sea-config with `main` only, `postject`). The spike repeats both steps on `tess/bundle-entry.cjs`, a stand-in for `main.ts` with the same `--internal-worker <kind>` contract.

| Asset | Added to the bundle | How it ships |
|---|---|---|
| `tesseract-core-simd-lstm.wasm.js` | 3.77 MiB | **inside the bundle**: the `.wasm.js` variant carries the binary inline, so esbuild needs no loader and there is no side file. The plain `.js` variants read a `.wasm` next to themselves and cannot be bundled |
| `eng.traineddata` (fast) | 5.23 MiB embedded (esbuild `loader: binary`, base64 in the JS) **or** 4.1 MiB as a SEA asset | three working options, all tested: **embedded** (one mechanism for the SEA and for the Docker `dude-devtools-hub.cjs`, which has no side files), **SEA asset** (`"assets"` in the sea-config, read with `sea.getRawAsset`; 1.1 MiB smaller and not duplicated on the heap, but a Docker `node bundle.cjs` run has no asset, so Docker would need a file), **file next to the executable** (`models/fast/eng.traineddata`, as `cloudflared`, WinSW and `sqlite-vec` ship today) |
| `pdfjs-dist` legacy | 3.66 MiB (`pdf.mjs` 1.14 + `pdf.worker.mjs` 2.52), already in the Hub bundle | bundled, with the fake-worker import SS3 uses |

Spike bundle 16.4 MiB (embedded model, both cores, pdf.js); SEA executables 104.5 MiB (asset) and 105.8 MiB (embedded) on a 89 MiB `node.exe`; both started with `--internal-worker tess` through `pool-sim.mjs` (allowlisted environment, heap 256) and recognized the Letter page: embedded 1562 ms wall, asset 1335 ms, file 1345 ms, peak RSS 238 to 258 MB, exit 0.

**Recommendation:** embed the fast model with `loader: { '.traineddata': 'binary' }` (+5.2 MiB) and ship the `simd-lstm` core only (+3.8 MiB): about **9 MiB** added to the Hub bundle, nothing added to the installer layout, and Docker and the SEA behave the same. Keep the SEA-asset route in reserve if bundle size matters later. A second language later is a file (or asset) per language, not a code change.

**One bundling trap, found and solved.** `pdfjs-dist` loads its canvas with `createRequire(import.meta.url)`; in an esbuild CJS bundle `import.meta.url` is empty, so pdf.js warns `Cannot access the require function` and has no `DOMMatrix`, `Path2D` or canvas factory. For text extraction (SS3) that is harmless. For rendering the worker must load `@napi-rs/canvas` itself (a native addon cannot be bundled), set `globalThis.DOMMatrix/Path2D/ImageData` from it and pass `getDocument({ CanvasFactory })` with `create/reset/destroy/getNoAlphaContext`. `pdf/render-page.cjs` has the working factory. It rendered an A3 page from inside the real SEA with the canvas in a `native/` folder next to the executable (`createRequire(<exeDir>/native/x.js)`), 438 ms, 350 MB peak RSS.

### Docker (`docker-scripts/run.sh`, `run2.sh`, `run3.sh`; logs `results/docker-run*.log`)

```
docker run --rm --memory 512m --memory-swap 512m -v <spike>/docker:/work node:24-alpine sh -c "adduser ... dude; su dude -s /bin/sh -c 'sh /work/run3.sh'"
```

- Alpine, musl, Node v24.24.0, uid 10001, cgroup `memory.max` 536870912. `npm install` of `pdfjs-dist` and `tesseract.js-core` only.
- A: dev layout, heap 256 and 512: ok, 1.34 to 1.38 s wall, peak RSS 244 to 245 MB.
- B: the esbuild bundle run as `node bundle --internal-worker tess` (the Docker Hub shape): ok, 1.52 s, 265 MB.
- C: the WASM cap behaves the same as on Windows.
- D: **no `@napi-rs/canvas` installed** (removed first): the canvas-free page extraction works.
- E: `@napi-rs/canvas-linux-x64-musl` (30.8 MB) as a side folder renders A3 at 300 DPI in the container: 691 ms, 323 MB. Then OCR of that rendered page through the bundle: 1.9 s, peak RSS 404 MB, text correct.
- Found on the way: the image's non-root user needs a passwd entry. A bare `-u 10001` fails with `uv_os_homedir ENOENT` inside the canvas loader. `apps/hub/Dockerfile` creates `dude` with `adduser`, so it is fine; keep it.
- `pdfjs-dist` declares `@napi-rs/canvas` as an optional dependency, so a plain install pulls the native package. The repo's `package-lock.json` already has it.

## 2. Rendering PDF pages (`pdf/render-page.cjs`, `pdf/render-bench.cjs`)

Fixtures (`pdf/make-pdfs.mjs`): a printed corpus page as a full-page JPEG in a PDF (what a scanner exports) at Letter, A4, A3 and A0 (A0 scanned at 150 DPI). Each measured in its own process; times are pdf.js `render` and `canvas.toBuffer('image/png')`.

| Page | Pixels at 300 DPI | Open ms (cold) | Render ms | PNG encode ms | PNG size | Peak RSS MB |
|---|---|---|---|---|---|---|
| Letter | 2550x3301 (8.4 MP) | 243 | 356 | 367 | 574 KB | 210 |
| A4 | 2480x3509 (8.7 MP) | 185 | 341 | 398 | 606 KB | 215 |
| A3 | 3509x4963 (17.4 MP) | 185 | 606 | 713 | 921 KB | 343 |
| A0 | 5320x7520 (40 MP, **capped** from 139 MP; effective 161 DPI) | 178 | 1150 | 1626 | 1.5 MB | 621 |

Peak RSS is about 90 MB plus 14 MB per megapixel, and it is **native** (Skia), so the heap cap does not bound it. **Cap per page:** scale = min(300/72, 10 000 / longest side, sqrt(25e6 / page area)), which keeps A3 at 300 DPI (17.4 MP) and renders an A2 near 225 DPI; the cap is applied before the canvas is created. A page that needs more is OCRed at the capped resolution and flagged, never refused. (`render-page.cjs` currently uses 40 MP, the part-A guard; 25 MP is the recommendation because a 40 MP page plus Tesseract exceeds 512 MB: 712 MB measured.) Render and OCR should run in separate steps, or the canvas must be released before Tesseract starts.

JPEG output is not worth it: the PNG encode is 0.4 s, and Leptonica reads both.

**Which canvas.** pdf.js in Node needs `@napi-rs/canvas` (it says so and wires itself up, unless bundled; see above). It worked on the first try on Windows (win32-x64-msvc, 37 MB: a 27.7 MB `.node` plus a 10.9 MB `icudtl.dat`) and Alpine (linux-x64-musl, 30.8 MB). It is a native addon: it cannot go inside the SEA, so it would be a per-platform side folder like `cloudflared` and `sqlite-vec` (`hub:stage` already stages such files). That is 31 to 37 MB per platform for rendering.

**Canvas-free alternative for scans (`pdf/image-extract-ocr.mjs`).** For a page whose operator list is one `paintImageXObject` and nothing else visible (what scanner apps and Samsung image pages write), pdf.js returns the decoded pixels (`page.objs.get`, RGB, 25.2 MB for 2550x3300) with no canvas at all (this was run in the container with `@napi-rs/canvas` uninstalled): open plus operator list 180 ms, PNG by `node:zlib` level 1 in 40 ms (581 KB), PPM in 3 ms, BMP in 33 ms; peak RSS 119 MB (against 210 MB). Tesseract read the PNG, BMP and PPM with CER 0.00%, and at 184 MB peak RSS. Use the image path whenever the page is a single image covering at least 90% of the page, and the canvas path for everything else (vector, mixed, scans with a text overlay). Then the native canvas is needed only for the minority case, and could be left out of the first release with a "page not rendered: needs the rendering component" state.

## 3. Samsung Notes vector recovery (PD-231)

### What the Hub fixture is
`apps/hub/src/savesphere/import/importers/samsung-notes/samsung-fixtures.ts`: `inkNotePdf()` = `buildFixturePdf({ pages: [{ image: true } x 3] })` (`processing/pdf-fixtures.ts`): each page content is `q 200 0 0 200 72 400 cm /Im1 Do Q` and `Im1` is a 1x1 DeviceGray image. So the fixture is a **raster** stand-in with no text layer: it exercises "no text, send to recognition", not vector recovery. `mixedNotePdf()` is a text page plus the same image page. The recovery run over both: 0 paint paths, 0 strokes, image operators 3 and 1. Track C needs a vector fixture; the generator below is the proposal for it.

### The recovery (`samsung/recover-lib.mjs`, pure JavaScript, no canvas)
1. `getOperatorList()` with a graphics-state walk (save, restore, `cm`, line width, fill and stroke RGB). pdf.js 6.5 delivers one `constructPath` per painted path: `[paintOp, [path data], bbox]`, subpath codes 0 move, 1 line, 2 cubic, 3 quad, 4 close. Curves are flattened (8 steps).
2. **Classify.** Not ink: a fill covering at least 85% of the page in both directions or a white fill (`background`); a stroked straight line longer than 30% of the page with a width under 1 pt (`template-rule`); light colour with a hairline width (`pale`). Everything else is a pen path.
3. **Stroked pen path** (`S`): the path is the stroke.
4. **Filled pen path** (`f`, a closed outline): two methods.
   - **Pairing** (primary). If the outline is `[edge A forward, cap, edge B backward, cap]` with equal vertex counts on both edges, vertex k pairs with vertex (S - k) mod n for one constant S. S is found by search (smallest median pair distance, coarse on 32 vertices then exact), the pairs' midpoints from tip to tip are the pen path, and a self-crossing cursive loop survives. It is accepted only if the pair distance is consistent and narrow, otherwise the path falls back. Start = the tip nearer vertex index 0 (an outline path starts at pen-down).
   - **Raster skeleton** (generic fallback). Nonzero scanline fill of the outline at about 7 px stroke width, Zhang-Suen thinning, a heading-continuation trace that passes junction zones twice, loop splicing, spur removal, smoothing, 1 pt resampling.
5. Strokes keep file order (the pen order), are scaled to pixels (x3), given synthetic timestamps (7.5 ms per point, 150 ms between strokes) and a constant pressure of 0.5, and go to the part-A helper's `ink` command (`InkRecognizerContainer`, one API per process).

### The synthetic Samsung-like PDFs (`samsung/gen-samsung-pdfs.mjs`)
**Assumption, not verified against a real export:** a Samsung Notes handwritten page has no text layer, and each pen stroke is vector path data. Three shapes are generated from the 12 part-A Hershey stroke sets (the same ground-truth text), on Letter pages with a 500 pt text block, pen width 0.8 to 2.3 pt from pressure:
- `filled`: each stroke is one closed filled outline with pressure-dependent width (left edge as cubic Béziers from a Catmull-Rom fit, round caps, right edge back);
- `filled-ruled`: the same on a white page with ruled-paper template lines (stroked hairlines) and a margin line, which the recovery must not read as ink;
- `stroked`: each stroke as a stroked polyline (constant 1.8 pt, round caps and joins).

The `filled` shapes are symmetric by construction, so the pairing method is close to its best case on them; a real exporter that strokes polylines with Skia (round joins add vertices on one side only) or that tessellates a stroke into many small shapes would not pair, and would use the skeleton or need stroke grouping (not built).

### Results (`node samsung/run-samsung.mjs`, `node score.mjs results/samsung`, `node samsung/summarize.mjs results/samsung`; 36 PDFs, one recognizer process each)

| Variant | Faces | n | CER strict | WER strict | CER loose | word recall |
|---|---|---|---|---|---|---|
| filled (pairing) | realistic (scripts, cursive, futural) | 9 | **0.7%** | 3.5% | 0.7% | 97.1% |
| filled-ruled (pairing) | realistic | 9 | **0.7%** | 3.5% | 0.7% | 97.1% |
| stroked | realistic | 9 | **0.4%** | 2.3% | 0.4% | 98.2% |
| filled / filled-ruled / stroked | stress (scriptc) | 3 each | 40.7% / 40.7% / 43.0% | 72.1% / 72.1% / 75.7% | 40.0% / 40.0% / 42.3% | 29.6% / 29.6% / 27.9% |
| filled, **skeleton fallback only** | realistic | 9 | **18.3%** (print `futural` 0.3%; `scripts` 25.1%; `cursive` 29.4%) | 41.2% | 18.1% | 62.1% |
| filled, skeleton fallback only | stress | 3 | 47.9% | 85.7% | 45.9% | 19.5% |

Reference points: the original (not PDF) Hershey strokes in part A: scripts 0.3%, cursive 0.7%, print 0.3%, ornate 43.7%. So recovery loses nothing on these shapes with pairing, and the ornate face is simply beyond the recognizer (stress, not gated).

- **Stroke counts.** Pairing returns exactly one stroke per pen path (113 of 113 on the cursive 4-line note); stroked returns one per path. The skeleton fallback gives 38 ribbons about 43 strokes (extra fragments at self-crossings).
- **Template and background.** `filled-ruled` scores identically to `filled`: 26 of 26 ruling lines and the white page rectangle were skipped, with no ink lost. A template drawn in a colour that is dark, or as filled rectangles, would not be skipped by these rules; the real-export check reports how many paths were skipped.
- **Scale.** The recognizer is not sensitive to the point-to-pixel scale: x1 0.8%, x2 1.1%, x3 0.7%, x4 0.6%, x6 0.9% (realistic faces, filled). Point density (resampling at 0.25 to 2 pt) made no difference.
- **Speed.** Recovery median 145 ms and worst 1.07 s per page (a 300-path ornate page); the recognizer 0.3 to 0.65 s inside the engine, 0.6 s per process. A page is about 1 s.
- **Fallback when recovery fails.** Rendering the same pages at 300 DPI (pdf.js + canvas, 0.5 s) and OCRing the image: Tesseract fast gives CER 7.1% (filled), 11.8% (filled, ruled paper), 29.6% (stroked, thin constant-width line) on the realistic faces, 15% to 20% on the ornate face; Windows OCR gives 58% to 62% (it is a printed-text engine). So recovery is worth 10x to 40x in CER where it works, and when it cannot work the Tesseract rendering path is the right fallback and Windows OCR is not.
- **Limitations, recorded.** Only outlines that pair, or that thin cleanly, are recovered. Pen colours, highlighters (wide, translucent fills: a highlighter would be read as ink by these rules; it needs the fill alpha or blend state), erasures drawn as white fills, pages clipped by `W n`, and text mixed into the same page are not handled. Strokes from many tiny shapes (dabs) would need grouping. Pressure is not recovered (constant 0.5); width is available from the outline for a later "Edit as ink".

### The real-export check (OWED-LIVE-PASS)
`samsung-check.mjs <export.pdf>` in the spike folder (`npm install` once; build the recognizer with `build.ps1`, or pass `--exe`). It prints counts only, never text, coordinates or content, and the stroke file handed to the recognizer is a temp file deleted at once:

```
node samsung-check.mjs "C:\path\to\export.pdf"
```

Output: file size; pages; pages with a text layer; image-only pages; pages with vector ink; pages with recovered strokes; paint paths; pen paths split into fill and stroke; skipped (background, template rule, pale); image operators; recovered strokes and points; outlines recovered by pairing and by the skeleton; recognized non-space characters; pages recognized and failed; elapsed time; then one count line per page. Pass: `pagesWithStrokes` is above zero on a handwritten export, `outlinesPaired + outlinesSkeleton` plus `strokePaths` matches `penPaths`, and `recognizedChars` is plausible for the page. If `paintPaths` is 0 and `imageOps` is above 0 on a handwritten page, the export keeps ink as a raster and PD-231's vector path does not apply to it: that page goes to OCR (Tesseract, per the figures above). Please send back the counts only.

## 4. ML Kit Digital Ink Recognition (OWED-LIVE-PASS)

Not runnable here: no Play services and no device (the emulator has none). Google's documentation states "Around 20MB of storage is required per language", that "each language requires some data to be downloaded prior to any recognition", and that downloads are on demand through `RemoteModelManager` (`download`, `isModelDownloaded`, `deleteDownloadedModel`); the page lists `com.google.mlkit:digital-ink-recognition:19.0.0` (https://developers.google.com/ml-kit/vision/digital-ink-recognition/android, fetched 2026-12-10). The page does not say whether Play services is required or whether recognition works offline after the download; that, the English model download on the S25 Ultra, and recognition of real strokes remain the owner's pass. The figures above for the Windows recognizer are the only stroke-recognition figures this spike has; ML Kit's must be measured on the same stroke sets (export the part-A stroke JSON to the device test).

## 5. Thresholds for the Track C suite

Each is set well inside the measured value (about 2x for tight classes, wider for noisy ones), on the synthetic corpus only. They are regression gates, not product claims. Classes marked "record" are measured and written to the report but not asserted. Part A's Windows rows are repeated so the suite has one table.

| Class | Engine | Measured | Gate |
|---|---|---|---|
| Printed 300 DPI (9 to 14 pt) | Windows OCR | CER 0.2%, WER 1.3%, recall 99.7% | CER at most 2%, WER at most 5%, recall at least 97% |
| Printed 300 DPI | Tesseract fast | CER 0.0%, WER 0.0%, recall 100% | CER at most 1%, WER at most 3%, recall at least 98% |
| Low-res clean (72 to 150 DPI) | Windows OCR | CER 0.4%, recall 98.8% | CER at most 2%, recall at least 95% |
| Low-res clean | Tesseract fast | CER 0.1%, recall 100% | CER at most 1.5%, recall at least 97% |
| Photographed, mild (a-mild) | Windows OCR | CER 1.6% | CER at most 5% |
| Photographed, mild (a-mild) | Tesseract fast | CER 2.3% | CER at most 6% |
| Photographed, moderate and skew (b, d) | Tesseract fast | CER 4.6% and 7.1% | mean CER at most 12%; Windows: record (25.7%, 18.5%) |
| Photographed, rough (c) | both | 99.0% and 85.2% | record only |
| Handwriting-style images (Caveat, Indie Flower) | Tesseract fast | CER 1.1% to 3.4% | CER at most 8% per file |
| Handwriting-style images (all 9 incl. connected cursive) | Tesseract fast | CER 10.0% | class mean at most 20%; Windows: record (41.4%) |
| Strokes: print (`futural`) | Windows ink recognizer | CER 0.3%, WER 3.5% | CER at most 2%, WER at most 8% |
| Strokes: joined script (`scripts`, `cursive`) | Windows ink recognizer | CER 0.3% to 0.7%, WER 1.8% | CER at most 2%, WER at most 6% |
| Strokes: ornate (`scriptc`) | Windows ink recognizer | CER 43.7% | record only |
| Strokes rendered to PNG, print | Tesseract fast | CER 0.0% | CER at most 2% |
| Strokes rendered to PNG, all 12 | Tesseract fast | CER 11.0% | class mean at most 22%; cursive faces: record |
| Samsung synthetic, vector recovery (filled, filled-ruled, stroked), realistic faces | pairing + Windows ink recognizer | CER 0.7%, 0.7%, 0.4%; WER 3.5%, 3.5%, 2.3% | CER at most 2%, WER at most 8%, and strokes recovered equal pen paths (exact), ruling and background skipped (counts equal 26 and 1 on `filled-ruled`) |
| Samsung synthetic, ornate | same | CER 40.7% to 43.0% | record only |
| Samsung synthetic, skeleton fallback (pairing disabled), print `futural` | skeleton + Windows ink recognizer | CER 0.3% | CER at most 2%; cursive (25% to 29%): record, but strokes recovered at least 80% of pen paths |
| Samsung synthetic rendered to 300 DPI, OCR fallback | Tesseract fast | CER 7.1% (filled), 11.8% (ruled), 29.6% (stroked) | filled and ruled: CER at most 20%; stroked: record. Windows OCR (58% to 62%): record |
| Image-bomb refusals (part A) | guard | 4 of 4 refused at 7.7 MB peak | all refused, peak working set under 50 MB |
| Tesseract worker resources | pool shape, Letter 300 DPI | 184 to 273 MB peak RSS, 1.0 to 2.3 s | peak RSS at most 400 MB, wall at most 15 s (CI is slower), no `ok:false` |
| PDF render cap | pdf.js + canvas | A3 17.4 MP 343 MB | a 139 MP page is rendered at no more than 25 MP and 10 000 px per side, peak RSS at most 450 MB, flagged "reduced resolution" |
| ML Kit Digital Ink | on device | not measured | **OWED-LIVE-PASS**: set after the S25 Ultra run on the same stroke sets |

Timing is not gated tightly (the machine was busy during measurement); the gates use generous wall-clock limits and only the memory and CER gates should be treated as hard.

## Decision for the owner and plan amendments

1. **Default OCR engine (PD-229).** The data says Tesseract is equal on clean scans and much better on photographed, skewed and handwriting-like images; Windows OCR is 10x faster. Options: (a) as written (Windows first, Tesseract fallback) and accept 36% CER on photos; (b) **Tesseract the default OCR on every platform**, Windows OCR kept for the fast path of clean scans only if a cheap cleanliness test exists, so a Windows Hub and a Docker Hub return the same search results; (c) run both on low-yield pages and keep the longer text. Recommendation: (b). The Windows helper stays mandatory for strokes (Samsung recovery, Hub-fallback ink), where it is far better than anything else here.
2. **PD-229 memory wording.** State that the worker heap cap does not bound the OCR worker; the OCR kind uses a 512 MB class, a pixel cap and the WASM page cap.
3. **PD-230 rendering.** 300 DPI capped at 25 MP and 10 000 px per side; image-only pages take the canvas-free path; the native canvas (31 to 37 MB per platform, a side folder, not in the SEA) is needed only for vector or mixed pages and can be deferred.
4. **PD-231.** Vector recovery is a go on the synthetic evidence for strokes and for symmetric outlines, no-go to claim for real exports until `samsung-check.mjs` has run on one. The Track C fixture set needs a vector Samsung fixture (the generator), because the Hub's `inkNotePdf()` is a raster.
5. **Owed:** the real Samsung export check, ML Kit on the S25 Ultra, part A's service-account proof, a 10 to 20 page batch run (memory growth across a 500-page PDF in one worker), real handwriting and real pen strokes.

## Files

`tess/` (`tess-engine.cjs`, `tess-worker.cjs`, `pool-sim.mjs`, `run-tess.mjs`, `bundle-entry.cjs`, `build-bundle.mjs`, `build-sea.mjs`, `try-*.mjs`, `cer-pages.mjs`), `pdf/` (`pdfkit.mjs`, `make-pdfs.mjs`, `render-page.cjs`, `render-bench.cjs`, `image-extract-nocanvas.mjs`, `image-extract-ocr.mjs`, `raw-to-image.mjs`), `samsung/` (`gen-samsung-pdfs.mjs`, `recover-lib.mjs`, `recover-one.mjs`, `run-samsung.mjs`, `render-ocr.mjs`, `summarize.mjs`, `diag.mjs`, `geom-err.mjs`, `viz.mjs`, `dump-ops.mjs`, `fixture-entry.ts`), `samsung-check.mjs`, `docker-scripts/`, `corpus/samsung/*.txt` (ground truth), `results/tess-fast`, `results/tess-best`, `results/samsung`, `results/samsung-skel`, `results/samsung-scale{1,2,4,6}`, `results/samsung-img-tess`, `results/samsung-img-win` (summaries), `results/docker-run*.log`, and the logs. `score.mjs` gained the `samsung` sample class (additive); `package.json` gained `tesseract.js-core`, `tesseract.js` (reference only), `pdfjs-dist` and `esbuild`.
