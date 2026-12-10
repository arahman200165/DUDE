# 32-SS4 canvas spike (Milestone 966): results

Date: 2026-12-10. Host: Windows 11 (10.0.26300), AMD Ryzen 9 5900X (24 logical cores), NVIDIA GeForce RTX 3070 Ti, Node v24.21.0. Spike folder: `docs/delivery/spikes/ss4/canvas/` (own `package.json`; `node_modules/`, `out/` and `excalidraw/node_modules` are git-ignored; nothing outside this folder was changed, nothing committed; no root install, no global install, no emulator used). The ink spike files (`../ink/src/*`, `../ink/fixtures/*`) are imported unmodified.

## Verdict

| # | Proof (PD-217 "Canvas (966)") | Verdict | Headline numbers |
|---|---|---|---|
| 1 | Prototype engine on Yjs, framework-free, own stack | **PASS** | engine 103 KB min / 35 KB gzip (excludes Yjs and Tiptap; includes the ink codec, TS brush, `rbush`, `fractional-indexing`); 5,000 elements load in 137 to 181 ms (decode 60 to 70 ms, index and records 78 to 110 ms); hit test 0.013 to 0.023 ms; rbush query 0.015 to 0.027 ms |
| 2a | 60 fps pan and zoom, 5,000 mixed elements, desktop (Chromium 153) | **PASS on the harness that can measure it**; display-paced 60 fps on a real display **OWED-LIVE-PASS** | headless 60 Hz, 6 scenarios, median of 3 runs: median frame 16.7 ms, **p95 16.7 to 16.8 ms**, dropped 0 to 0.7 %, JS work p95 1.8 to 10.6 ms |
| 2b | Same in Electron 45 (Chromium 156) | **PASS for main-thread cost**, display pacing **OWED-LIVE-PASS** | uncapped GPU run: work p95 0.3 to 0.6 ms for pan/fling, 0.4 ms pinch (max 14.2 ms); see the RDP caveat |
| 2c | Drag of 50 selected elements while tiles invalidate | **FAIL on the GPU canvas path** (PASS on software canvas) | GPU: work p95 47 to 51 ms, 19 to 21 % of frames over 25 ms; software: 4 to 12.5 ms. Needs a transient drag layer (see "Changes asked") |
| 2d | S25 Ultra WebView at least 50 fps | **PARTIAL (proxy only); real device OWED-LIVE-PASS** | 4x CPU throttle, GPU path: pan p95 10.3 to 15 ms, pinch p95 7.2 ms (p99 32 ms), fling p95 23.5 ms (3.8 % over 25 ms); 4x throttle on the software path fails (25 to 44 fps) |
| 3 | Offline merge: add, move, erase, z-order, connector rebinding, delete vs move | **PASS** | 5 vitest tests: identical snapshots in 5 merge orders, delete wins over move, 25 randomised three-replica runs converge, no erased ID survives |
| 4 | Text elements with IME (Tiptap on a `Y.XmlFragment`) | **PASS with plan change** in Chromium via CDP; Android and Windows real IME **OWED-LIVE-PASS** | composition, commit, cancel and remote edits mid-composition pass; one case (a remote insert exactly at the caret) leaves the preedit text duplicated in 8 of 14 raw runs; deferring remote updates while composing passes 9 of 9 |
| 5 | Size and ceiling | **PASS** | 5,000 mixed elements = **948,210 B = 0.904 MiB (22.6 % of 4 MiB)**; 190 B per element |
| 6 | Excalidraw (MIT) comparison, same scene | **DONE (rough)** | bundle 8.3 MB min / 2.5 MB gzip against 0.55 MB / 0.18 MB for the whole bench bundle; 37 to 40 fps pan and 9 to 12 fps pinch on the same harness |

**Go/no-go reading.** The architecture holds: pan and zoom of 5,000 elements costs under 2 ms of main-thread time per frame on the GPU path and holds 60 fps on the software path in headless Chromium. The two real gaps are (a) editing under load (drag), which the prototype handles badly on the GPU canvas path and which has a known fix, and (b) nothing here proves 60 fps on a display or 50 fps on the S25 Ultra, because this session is a Remote Desktop session (below) and no device was used. **Recommendation: GO on PD-233 (own engine), with the amendments under "Changes asked", and keep the two device proofs open in the acceptance script.** This does not reopen PD-233.

## Versions

| Item | Version |
|---|---|
| Chromium (Playwright) | 153.0.8010.12 (`playwright` 1.63.0 from the repo root); headless shell uses SwiftShader (CPU), headed uses ANGLE/D3D11 on the RTX 3070 Ti |
| Electron | 45.0.0 (Chromium 156.0.8078.48, Node 24.x) from the repo root |
| yjs / lib0 | 13.6.33 (single instance, repo root; both the canvas code and the ink store are aliased to it) |
| Tiptap | `@tiptap/core`, `starter-kit`, `extension-collaboration` 3.32.0, `@tiptap/y-tiptap` (repo root) |
| rbush | 4.0.1, **MIT** (its one dependency `quickselect` 3.0.0 is ISC) |
| fractional-indexing | 3.2.0, **CC0-1.0** |
| vitest | 4.1.12 |
| Excalidraw | `@excalidraw/excalidraw` 0.18.1, **MIT**, with react / react-dom 19.1.0 |
| Ink building blocks | ink spike: codec (1/32 unit Rice), `InkStore` blob layout, TS stock brush tessellator, `big-note20` fixture (31,371 strokes) |

## 1. The prototype engine

Files: `src/doc.ts` (model), `src/engine.ts` (renderer, input, hit testing), `src/scene.ts` (scene generator), `src/text-edit.ts` (Tiptap mount), `bench/` (harness pages).

**Model.** One `Y.Map` `elements` keyed by element ID; each entry is a nested `Y.Map` with `k` (kind: ink, text, shape, connector, image, card, frame), `z` (fractional index), `x` (transform: `[e,f]` or six numbers), `w`/`h`, `s` (style), `d` (data; for ink the PD-219 blob from the ink spike, so ink elements are stroke entries with `c`/`x` fields exactly as in the ink store), `p` (frame parent), `f` (a `Y.XmlFragment` for text), `ba`/`bb` (connector bindings, separate keys per end) and `pa`/`pb` (free end points). Nested maps give field-level merge and "a write to a deleted element is a no-op" by construction. z order is the total order (z, ID): fractional keys collide when two replicas insert at the same place, and the ID breaks the tie identically everywhere.

**Rendering.**

- Tiled 2D canvas layer: 512 px tiles at quarter-octave zoom levels (steps of 19 %), cached per (level, tile); an element change invalidates the tiles it touches at every cached level (old and new bounds); the cache is capped at 180 tiles (180 MiB of raster).
- Per-element tessellation (the ink spike's TS brush) is cached as a `Path2D` and built lazily on first draw (all 3,000 strokes: 34 to 60 ms).
- Level of detail: an element under 2 px on screen is one filled rectangle; text and cards narrower than 36 px are placeholders in the tile instead of DOM nodes.
- While tiles are missing (zoom changed), the previous frame is drawn scaled as a backdrop and up to 8 ms of tiles (at least one) are rasterised per frame, nearest the centre first.
- Text and cards are DOM nodes under one world-layer transform (capped at 260 visible nodes, culled with `rbush`); selection and handles are an overlay canvas.
- Pan and zoom: wheel (ctrl = pinch), two-pointer pinch, 10 % to 800 %. Hit testing: `rbush` candidates, top z first, exact test per kind (distance to the ink polyline, shape outlines, frame borders, connector segments). Selection: click, marquee, eight resize handles plus rotate handle, drag-move; connectors follow their bound targets and fall back to their free point when a target is deleted.

Screenshots of the loaded scene render correctly (`out/shot-*.png`, not kept).

**Not built (so the numbers do not cover them):** wet layer, undo and redo, snapping and alignment guides, frame grouping behaviour, copy and paste, keyboard path, real resize semantics (resize is a transform on each element; the real engine writes `w`/`h` for shapes and cards), an image attachment pipeline (bitmaps are generated per SHA-like seed; 24 distinct 256x192 noise images shared by the 250 image elements).

**Limitation found by design:** text and cards live in a DOM layer above the canvas layer, so a card can never sit between two ink strokes in z order. The z-index is still per element; the renderer draws DOM elements above all canvas elements. PD-233's "positioned DOM layers" implies this; Track D must either accept it or render cards into the canvas when they are overlapped by ink.

## 2. Benchmark

**Scene** (`src/scene.ts`, seed 966, `results/scene-stats.json`): 5,000 elements: 3,000 ink (3,000 real fixture strokes in 40 clusters of 75 consecutive strokes, shifted onto the canvas; 10 % with an explicit colour, 10 % with a moved transform), 650 shapes, 80 connectors and 20 frames (together the 15 % "shapes"), 500 text, 500 cards, 250 images; z-order shuffled across kinds. Canvas area 8,000 x 5,000 units: about 270 elements are visible at 100 %, about 1,000 at 50 % and all 5,000 at the 18 % fit zoom (the bench goes down to 10 %).

**Scenarios** (viewport 1600 x 900 CSS px, dpr 1; driven in the page through the real input handlers by synthetic wheel and pointer events, one step per `requestAnimationFrame`):

| Scenario | Duration | What it does |
|---|---|---|
| `pan-100` | 8 s | continuous wheel pan, about 1,200 px/s Lissajous path, zoom 100 % |
| `pan-25` | 8 s | same at 25 % |
| `pan-10-all-visible` | 8 s | same at 10 %: all 5,000 elements in view |
| `pinch-full-range` | 16 s | two-pointer pinch 10 % to 800 % to 10 % (about 0.8 octave/s), centre drifting, cold tiles at every new zoom level |
| `fling-50` | 9 s | three flings, 4,000 px/s start, exponential friction (tau 0.5 s), at 50 % |
| `drag-50-selected` | 6 s | 50 selected elements dragged in circles at 100 % (a Yjs write and tile invalidation every frame) |

Each scenario runs after a 40-frame warm-up at its start view with an empty tile cache. Metrics per run: frame intervals from `requestAnimationFrame` (median, p95, p99, max, share over 25 ms = "dropped"), main-thread work per frame (input, Yjs, render calls; excludes GPU raster), long animation frames, tiles rastered, JS heap, tile bytes, DOM nodes. **Each configuration was run 3 times; the tables show the median of the 3 runs** (raw JSON per run in `results/`).

### What can and cannot be measured in this session (read first)

This machine was driven over **Remote Desktop** (`rdp-tcp#0`, display adapter "Microsoft Remote Display Adapter", 59 Hz, next to the RTX 3070 Ti at 74 Hz). Evidence: an **empty page** in headed Chromium 153 gets `requestAnimationFrame` every **31.2 ms** (32 Hz) with default flags, 17.5 ms with `--disable-gpu-vsync --disable-frame-rate-limit`, and exactly 16.7 ms only in the headless shell. A first headed run (`results/chromium-headed-rdp-vsync-run0.json`) shows pan-100 at 75 fps one minute and 32 fps the next, with no change in our work time. So:

1. **Headed intervals are bounded by the display path, not by the engine**; the Electron run with vsync (`results/electron.json`) reads 32 fps in every scenario while its JS work p95 is 0.5 to 4 ms. It is recorded but proves nothing about 60 fps.
2. **Uncapped runs** (vsync and frame limit off) remove the display but also the back-pressure: `requestAnimationFrame` then runs hundreds of times a second because GPU work is queued, not awaited. Their value is the **main-thread work per frame** and the tail (p99, max), not the fps.
3. **Headless Chromium** (old headless shell, SwiftShader software GL and software canvas, a virtual 60 Hz BeginFrame clock) is the one configuration where a missed frame shows up as a longer interval, independent of RDP. It is also pessimistic (CPU raster, no GPU), so a pass there is meaningful. **This is the primary desktop 60 fps evidence.** One caveat: in Electron's vsync run the GPU process fell back to software (`gpu_compositing: disabled_software`, `2d_canvas: disabled_software`); in its uncapped runs it was enabled.
4. A real display-paced run on the owner's machine (locally, not over RDP) and the S25 Ultra are **OWED-LIVE-PASS**. The harness is `node run-chromium.mjs` and `electron.exe electron/bench-main.cjs`.

**Concurrent load.** Other agents were running during the whole session: two Android emulators (`qemu-system-x86_64` about 4.7 GB and `qemu-system-x86_64-headless` about 6.0 GB resident), two `java` (Gradle) processes (1.4 and 2.7 GB), `adb`, and a number of Chrome and WebView2 processes. Total CPU load sampled just before each run was 0.6 % to 58 % (listed per run in each JSON as `cpuLoadBefore`; headless: 4.2 / 12.7 / 8.9 %, headless 4x: 19 / 13 / 35.5 %, headed uncapped: 48.7 / 51.6 / 16.6 %, Electron uncapped: 29 / 41 / 58 %, Electron vsync: 10.6 / 0.6 / 5.1 %). The GPU was idle (P8, 0 %) at the start. A one-off scene regeneration ran for a few seconds during one matrix run. Medians of 3 absorb most of it; the spread between runs of one scenario was small except where noted.

### Headless Chromium 153, 60 Hz BeginFrame, software raster (primary desktop evidence)

Median of 3 runs. fps avg = frames per second over the run; frame = rAF interval in ms; dropped = intervals over 25 ms; work = main-thread ms per frame.

| Scenario | fps avg | median frame | p95 | p99 | dropped | work p95 | work max | tiles rastered | tile cache |
|---|---|---|---|---|---|---|---|---|---|
| pan-100 | 60.0 | 16.7 | 16.8 | 16.8 | 0 % | 1.8 | 9.9 | 34 | 180 MiB |
| pan-25 | 59.8 | 16.7 | 16.7 | 16.8 | 0.4 % | 3.1 | 8.1 | 34 | 180 MiB |
| pan-10-all-visible | 60.0 | 16.7 | 16.7 | 16.8 | 0 % | 5.4 | 10.6 | 36 | 180 MiB |
| pinch-full-range | 59.6 | 16.7 | 16.8 | 16.8 | 0.7 % | 10.6 | 23.7 | 525 | 180 MiB |
| fling-50 | 60.0 | 16.7 | 16.8 | 16.8 | 0 % | 2.1 | 12.0 | 35 | 180 MiB |
| drag-50-selected | 60.0 | 16.7 | 16.7 | 16.8 | 0 % | 12.5 | 15.0 | 2,959 | 180 MiB |

**Result: the 60 fps bar (p95 at most 16.7 ms is the ideal; here 16.7 to 16.8 ms, i.e. at the clock tick) is met in all six scenarios.** Pinch is the heaviest pan/zoom case (work p95 10.6 ms, max 23.7 ms: cold tiles at each zoom level; 25 frames per run were still showing a backdrop for a tile).

### Headed Chromium 153 and Electron 45, GPU, uncapped (main-thread cost and tail)

Median of 3 runs; "interval" values here are not display fps (see above), the work and tail columns are the content.

| Scenario | Chromium work p95 / max | Chromium interval p95 / p99 | Electron work p95 / max | Electron interval p95 / p99 | Electron dropped |
|---|---|---|---|---|---|
| pan-100 | 0.6 / 2.2 | 6.3 / 12.2 | 0.4 / 2.1 | 4.7 / 14.3 | 0 % |
| pan-25 | 0.3 / 4.0 | 1.0 / 20.9 | 0.3 / 5.1 | 0.9 / 18.2 | 0 % |
| pan-10-all-visible | 0.3 / 1.6 | 0.8 / 1.2 | 0.3 / 1.2 | 0.7 / 0.9 | 0 % |
| pinch-full-range | 0.4 / 14.5 | 3.1 / 17.1 | 0.4 / 14.2 | 2.5 / 15.0 | 0.5 % |
| fling-50 | 0.7 / 2.7 | 13.5 / 16.3 | 0.6 / 2.9 | 12.6 / 15.4 | 0.1 % |
| **drag-50-selected** | **51.4 / 64.9** | **54.2 / 57.0** | **47.4 / 83.4** | **49.9 / 59.7** | **19 %** |

For pan, fling and pinch the main thread is nearly idle (under 1 ms p95; the rest is GPU work the page does not wait for) and the worst single frame in a pinch is 14 ms, under one 60 Hz frame. **The drag scenario is the failure:** 3,400 to 3,500 tiles rastered in 6 s and 47 to 51 ms of work p95 on the GPU canvas path, against 12.5 ms on the software path and 4 ms in the Electron run whose canvas had fallen back to software. Rasterising a tile on a GPU-accelerated `OffscreenCanvas` costs roughly an order of magnitude more than CPU raster here. Re-rasterising tiles under a moving selection is the wrong design for this path regardless of the exact cause.

### Mid-range mobile proxy: CDP CPU throttling 4x (a proxy, not the S25 Ultra)

`Emulation.setCPUThrottlingRate` 4 slows the main thread (JS, and CPU raster in the headless shell); GPU work is not throttled. Two readings:

| Scenario | Headless 4x (CPU raster, pessimistic): fps / p95 / dropped | Headed GPU uncapped 4x: work p95 / interval p95 / p99 / dropped | Electron GPU uncapped 4x: work p95 / interval p95 / p99 / dropped |
|---|---|---|---|
| pan-100 | 43.8 / 49.9 / 29.5 % | 2.3 / 10.3 / 13.1 / 0 % | 1.7 / 6.8 / 10.3 / 0.1 % |
| pan-25 | 38.2 / 66.8 / 26.6 % | 2.3 / 15.0 / 37.8 / 4.2 % | 2.0 / 11.0 / 31.6 / 2.6 % |
| pan-10-all-visible | 24.7 / 66.6 / 97.5 % | 1.4 / 2.7 / 4.1 / 0 % | 1.3 / 2.2 / 2.6 / 0 % |
| pinch-full-range | 24.9 / 99.9 / 70 % | 1.8 / 7.2 / 32.3 / 1.2 % | 1.8 / 6.8 / 28.6 / 1.1 % |
| fling-50 | 44.1 / 33.4 / 29.4 % | 3.5 / 23.5 / 36.9 / 3.8 % | 3.0 / 18.1 / 24.0 / 0.8 % |
| drag-50-selected | 26.4 / 50.1 / 95.6 % | 19.1 / 30.6 / 35.6 / 28.5 % | 21.1 / 42.4 / 45.9 / 39.2 % |

Reading: with GPU raster (as on the S25 WebView) pan, zoom and fling keep the main thread at 1 to 4 ms and the tails under 38 ms (a single missed frame, not a stall), which is consistent with at least 50 fps; with the main thread and the raster both throttled (headless), pan-10 and pinch fall to 25 fps. The truth for the S25 Ultra lies between the two columns and is **OWED-LIVE-PASS** (an S25 Ultra core is rated faster per thread than this Ryzen, so a 4x throttle is probably conservative; that is an expectation, not a measurement). Drag fails here too.

### Other measured costs

| Item | Chromium headless | Electron (vsync run) |
|---|---|---|
| Load 5,000 elements: apply update + build index/records | 137 ms (60 + 78) | 165 ms (67 + 97) |
| First paint of zoom-to-fit, cold cache | 120 ms (4 frames) | 171 ms (4 frames) |
| Tessellate all 3,000 strokes | 34 ms | 47 ms |
| `hitTest` mean, 2,000 queries | 0.013 ms | 0.016 ms |
| `rbush` marquee query mean | 0.015 ms | 0.017 ms |
| JS heap after scenarios | 20 to 27 MB | 18 to 21 MB |
| Tile cache (capped) | 180 tiles = 180 MiB raster | same |
| Electron processes (end of 3rd run, working set) | n/a | Tab 258 MB, GPU 211 MB (465 MB private), Browser 94 MB, Utility 46 MB: about 610 MB total |

Memory for the headed Chromium runs was not captured per process (JS heap and the tile-cache estimate are in the JSON).

## 3. Offline merge (`merge.test.ts`, 5 tests, all pass)

- **Mixed scenario, both orders and a reversed third replica (5 replicas compared, identical snapshots).** Replica A: adds 5 ink, moves 3 shapes, erases ink0 and ink1, brings shape1 to the front, rebinds connector end b to shape5 and conn1 end b to shape7, restyles shape3, inserts into a text fragment. Replica B: adds 5 ink, moves ink0 to ink2 (two of them erased by A), moves shape1 and sends it to the back, rebinds conn0 end b to shape6 and end a to shape3, **deletes shape7**, moves shape3, inserts into the same text fragment. Merged: every addition from both sides survives; **delete wins over move** (ink0, ink1, shape7 gone, no resurrection); ink2 keeps B's move; the two connector ends bind independently (a = shape3 from B; b = one deterministic winner of shape5/shape6); a connector whose target was deleted falls back to its free point; restyle and move of shape3 both survive; both text inserts survive; z-order is one total order; 40 + 10 - 3 = 47 elements, no loss, no duplication.
- **z collisions.** Two replicas that append at the top produce the same fractional key; both elements exist and the (z, ID) order is identical everywhere; a later insert between the pair does not throw (a helper handles equal bounds).
- **Delete vs field writes** (move, restyle, z write) in both merge orders: the element stays deleted.
- **25 randomised three-replica runs** (60 random operations each: add, erase, move, reorder, connector rebind/unbind, restyle, random partial syncs, final syncs in random order): all converge, no erased ID survives, z order identical.
- **Known semantics (same as the ink store):** two concurrent moves of one element are last-writer-wins on `x`, not composed; a concurrent z-order change by two replicas converges to one winner; a connector bound to a deleted element becomes free (it is not deleted).

## 4. Text elements with IME (`ime-test.mjs`, results in `results/ime*.json`)

Setup: two Tiptap editors (replica A, replica B), each on its own `Y.Doc`, bound to the same logical `Y.XmlFragment` through a manual update relay. Tiptap `StarterKit` with block nodes and undo/redo removed (inline marks only, the Yjs history is the history) plus `Collaboration` from `@tiptap/extension-collaboration`; one editor per text element, mounted only while editing. IME is driven through CDP `Input.imeSetComposition` and `Input.insertText` in Chromium 153 (headless; page focus emulated). The `compositionstart`, `compositionupdate` and `compositionend` events fire as expected (for example `start, update:ni, update:你, update:你好, end:你好`).

| Test | Raw (Tiptap + `Collaboration`) | With "defer remote updates while composing" |
|---|---|---|
| T1 compose "ni", then "你", commit "你好"; peer converges | PASS | PASS |
| T2 a remote prefix insert lands mid-composition; the composition survives (`view.composing` stays true, the DOM keeps the preedit) and the text converges, no duplicate | PASS | PASS (remote text shown after the commit) |
| T3 a remote insert lands at the caret of the open composition | **FAIL intermittently**: the preedit "ni" stays in the document in front of the committed "你" (`hello world!!!ni你`); failed in 8 of 14 runs | PASS 9 of 9 |
| T4 composition mid-text, a remote edit later in the same paragraph | PASS | PASS |
| T5 composition cancelled (empty `imeSetComposition`) leaves no residue | PASS | PASS |

**Reading: PASS with a plan change.** Composition across remote updates works except when the remote insert lands at the composing caret, where the y-tiptap view rebuild commits the preedit as real text and then the IME commits again. The mitigation that passes is to hold remote updates for the document of the text element being edited until `compositionend` (plus about 120 ms for ProseMirror to settle), then apply them in one batch; a composition lasts well under a few seconds. Track D should build this in the sync layer (not in the editor) and add the T3 case to the canvas suite. Real IMEs (Windows Microsoft Pinyin and Japanese IME, Samsung Keyboard / Gboard on Android, with their different composition-event orders and cancel behaviour) are **OWED-LIVE-PASS**; CDP drives Chromium's text-input path but not an OS IME.

## 5. Size and ceilings (`results/scene-stats.json`)

| Case | Encoded state (yjs v1) | Notes |
|---|---|---|
| 5,000-element mixed canvas (3,000 ink, 650 shapes, 80 connectors, 20 frames, 500 text, 500 cards, 250 images) | **948,210 B = 0.904 MiB = 22.6 % of 4 MiB** (v2 encoding 738,436 B) | 190 B per element on average; loaded into a fresh doc in 38 ms in Node |
| per kind, measured alone | ink 179.6 B, shape 179.9 B, card 232.9 B, text 220.7 B, image 131.4 B, connector 186 B, frame 130.6 B | the ink figure is the stroke blob (about 100 B at 35 points) plus the nested-map overhead; shapes and text are mostly keys and styles |
| after erasing 510 ink elements | 873,216 B (-7.9 %) | `gc: true` frees the erased binary, as in the ink spike |

**Update sizes (PD-161: 256 KiB per update, PD-217: 64 KiB per transaction), measured on the loaded doc:** move one element 26 B; move 100 elements 1.9 KB; move 500 elements 9.4 KB; reorder one 32 B; restyle one shape 63 B; add one shape 134 B; erase one ink element 10 B; erase 500 ink 990 B (delete sets are range-coded). Adding in bulk costs about 190 B per element, so **a transaction of 300 mixed elements (paste, import, duplicate frame) is about 57 KB**; 500 would be about 95 KB and break the 64 KiB transaction rule. Dense ink adds more per element: use the ink spike's rule of 350 ink elements per transaction.

**Recommendation (the PD-233 "Size" paragraph): keep the 4 MiB PD-161 ceiling for `canvas` documents and do not file an amendment.** Reasons: 5,000 mixed elements is 0.9 MiB; the measured mean of about 190 B per element puts 10,000 elements at 1.9 MiB and 20,000 at 3.8 MiB; a canvas of 31,371 dense strokes (the ink spike's worst case) would be 4.1 MiB, so the ceiling stops that case, and it should be stopped, because the performance proof only covers 5,000 elements. Recommended limits instead, recorded in PD-233: a **hard cap of 10,000 elements per canvas** (about 1.9 MiB, a 2x margin for tombstones, history and larger ink), an **encoded-ink cap of 3 MiB** as in the ink spike, **300 elements per transaction** and **a split of any single stroke at 12,000 points** as in the ink spike; at the cap the canvas offers "Continue in a new canvas" or "Move to a frame in a new canvas". The Track D gate must benchmark 10,000 elements before the cap is raised above 5,000 in practice (not measured here). If the owner later wants more than 10,000, that is the moment for a PD-161 amendment for the `canvas` kind.

## 6. Excalidraw comparison (`excalidraw/`, `results/excalidraw*.json`)

Done with the same harness in the same session: `@excalidraw/excalidraw` 0.18.1 (MIT) with React 19.1, the same 5,000-element scene converted element by element (3,000 `freedraw` with the same fixture points and pressures, shapes, text, 80 arrows, 20 dashed rectangles, 250 images from the same 24 bitmaps; **cards became a container rectangle plus a bound text, so 5,500 Excalidraw elements**), viewport driven by `updateScene` (scroll and zoom) per frame, same scenarios (no fling or drag), headless Chromium 153 (software raster, 60 Hz), median of 3 runs.

| Scenario | Excalidraw fps avg | median frame | p95 | dropped | this prototype (same harness) |
|---|---|---|---|---|---|
| pan-100 | 39.9 | 33.2 | 33.4 | 50 % | 60.0 fps, p95 16.8 |
| pan-25 | 39.8 | 33.2 | 33.4 | 51 % | 59.8 fps, p95 16.7 |
| pan-10-all-visible | 39.0 | 33.2 | 33.4 | 52 % | 60.0 fps, p95 16.7 |
| pinch-full-range | 8.9 | 66.7 | 316.7 | 99 % | 59.6 fps, p95 16.8 |

With 4x CPU throttle Excalidraw falls to 12 fps (pan-100) and 1.7 fps (pinch); this prototype's software-path throttled numbers are above. Bundle: **Excalidraw 8,293 KB minified, 2,517 KB gzip** (plus 141 KB CSS and fonts) as one esbuild bundle with React; the prototype's engine is 103 KB / 35 KB gzip, and the whole bench bundle including Yjs, Tiptap and the Collaboration extension is 548 KB / 177 KB gzip.

Honest limits of this comparison: it is a quick conversion, not an Excalidraw expert's tuning (no `viewModeEnabled`, no culling hints, no grouping of freedraw), the driver pushes React state per frame (which Excalidraw's own wheel handler would too), the headless software canvas is a harsher environment than a GPU, and freedraw in Excalidraw re-rasterises the whole scene per frame (its static canvas is not tiled). It supports the rationale in PD-233 (a React runtime, its own ink, a scene model needing an adapter) but is not a ranking of the two products. Excalidraw's interaction model (arrow binding, frames, library, collaboration) is far more complete than this prototype's.

## Changes this spike asks for

1. **PD-233 rendering.** Add: tile layer with quarter-octave levels, backdrop-while-rasterising, level of detail under 2 px, placeholders for DOM elements under 36 px, DOM layer capped at about 260 nodes; and **a transient drag layer**: while a selection is dragged, resized or rotated, draw the selected elements on the overlay canvas (cached `Path2D`s) and exclude them from tile rasterisation; write the transform to Yjs on drop (and throttled, for presence), invalidate tiles once. The benchmark in the Track D suite gains the `drag-50-selected` scenario and must pass it on the GPU path.
2. **PD-233 size.** Replace the open "ceiling is set by the Milestone 966 measurement" with the recommendation in section 5: 4 MiB ceiling kept, hard cap 10,000 elements, 3 MiB encoded ink, 300 elements per transaction; no PD-161 amendment now.
3. **PD-233 text.** Add the rule "remote updates to the document are held while a text element is composing and applied at `compositionend`", the T3 test, and the live IME passes (Windows, Samsung Keyboard) to the acceptance script.
4. **PD-217 canvas proof wording.** The 60 fps proof as written ("on desktop Electron") cannot be settled in a Remote Desktop session. Record the proof as: headless 60 Hz harness PASS (this spike), display-paced fps in Electron on the owner's physical display and 50 fps on the S25 Ultra as OWED-LIVE-PASS, with `electron/bench-main.cjs` and `run-chromium.mjs` as the scripts.
5. **z-order and DOM layers.** Record the limitation that DOM elements (text, cards) draw above canvas elements; per-element z still orders within each layer.

## What was not done

- S25 Ultra and Android WebView fps, real Android and Windows IMEs, a display-paced 60 fps run: OWED-LIVE-PASS (above).
- 10,000-element and ink-dense (one 5,000-stroke canvas) benchmarks, a multi-touch pinch with real fingers, a wet layer, presence, copy and paste, snapping.
- Per-process memory for headed Chromium; GPU time (no tracing).
- Excalidraw tuned or driven through its own input handlers.

## How to rerun

```
cd docs/delivery/spikes/ss4/canvas
npm install                                  # rbush, fractional-indexing, vitest (spike-local)
node node_modules/vitest/vitest.mjs run      # merge tests
node build.mjs node && node out/gen-scene.mjs  # scene + size numbers (out/scene-5000.bin)
node build.mjs bench && node build.mjs ime     # bench.html, ime.html (esbuild from the repo root)
node run-chromium.mjs --headless --runs 3      # also: --throttle 4, --uncapped (headed)
../../../../../node_modules/electron/dist/electron.exe electron/bench-main.cjs --runs 3 [--uncapped] [--throttle 4]
node ime-test.mjs [--defer]
node summarize.mjs results/chromium-headless.json
# Excalidraw: cd excalidraw && npm install && cd .. && node build.mjs excalidraw-scene && node out/gen-excalidraw.mjs && cd excalidraw && node build.mjs && node run.mjs
```
