# 32-SS4 ink spike, part B (Electron pen input, Android wet layer, Android renders): results

Date: 2026-12-10. Host: Windows 11 (10.0.26300), 1920x1080 display at about 75 Hz (frame p50 13.3 ms), Node 24.21.0. Part A is `RESULTS_A.md`. Nothing outside `docs/delivery/spikes/ss4/ink/` was changed and nothing was committed: `apps/mobile` is clean (the prototype module was saved as a patch and deleted, `git status` shows no `apps/` change). No global install; one Docker image (`linuxserver/ffmpeg`, 270 MB) was pulled to decode screen recordings.

## Summary and verdicts

| # | Proof | Verdict | Headline numbers |
|---|---|---|---|
| 1a | Electron: pressure, tilt, twist, pen type through Pointer Events | **PASS (synthetic CDP pen)**, real Windows pen OWED-LIVE-PASS | 1,543 of 1,543 events per run arrived; `pointerType` pen 100 %; pressure error 0, tiltX/tiltY error 0 degrees, twist exact 100 %; barrel bit (buttons 2) passes; the eraser bit (32) is dropped by CDP |
| 1b | Electron: `desynchronized` canvas, coalesced and predicted events, wet stroke with the TS renderer | **PASS with a finding**, real pen latency OWED-LIVE-PASS | event to draw done p50 **0.3 ms** (draw in the handler) vs **6.0 ms** (draw in rAF, p95 12.5); predicted events 5.1 per move (max 10); wet tessellation p95 0.1 to 0.4 ms; the first frame after idle hitches to 40 ms unless a rAF loop runs |
| 1c | Electron: frame time under a dense page | PASS | 1,525-stroke page redrawn every frame: draw call p50 0.5 ms, p95 0.7 ms; no frame over 20 ms during a stroke once the rAF loop is continuous |
| 2a | Android: androidx.ink wet layer over the locked-down WebView, handoff over the bridge | **PASS on the emulator for the handoff mechanism, PARTIAL for the visual proof** | 30 of 30 strokes handed over and acked; stroke finish to dry painted p50 77 ms (p95 145); in 54 captured handoffs 0 neither-frames except one 4 ms probe gap, 0 doubling except 3 probe samples with the wet copy held 0 ms; **the front-buffered wet stroke is never visible in an emulator capture** (see 2.3), so the real "no flicker" proof is OWED-LIVE-PASS on the S25 Ultra |
| 2b | Android: palm rejection, eraser button, scroll/rect reporting | PASS (synthetic events and adb) | 10 of 10 finger events during a pen stroke ignored and the stroke intact; `BUTTON_STYLUS_PRIMARY` detected 3 of 3 (no stroke created); a finger swipe scrolled the WebView and the rect was re-reported 4 times, committed strokes stayed attached |
| 2c | Android: toolchain, size, Compose | **PASS** | androidx.ink **1.0.0** builds in the repo as is (Kotlin 2.1.20 plugin, AGP 8.12.0, Gradle 9.3.1, minSdk 29, compileSdk 36); **no Compose compiler plugin and no Compose artifact on the runtime classpath** for the View API; library minSdk 23; native `libink.so` 1.27 MB per ABI (about 0.52 MB deflated) |
| 3 | Android reference renders and the diff | **PASS** | against the TS port on 5 fixtures: mismatch **1.7 % to 3.8 %** (bar 5 %), ink-mass difference **0.09 % to 0.67 %** (bar 5 %); 96.8 % to 99.7 % of the mismatched pixels are explained by a 1 px shift (edge anti-aliasing) |
| 3b | PD-220 renderer decision | **TS port ships everywhere; the WASM build is only the test oracle** | the TS port is closer to Android than the C++ core at HEAD is (ink-mass difference 0.09 to 0.67 % vs 0.57 to 2.08 %) |
| 4 | S25 Ultra latency, handoff, S Pen button; Windows pen latency | **OWED-LIVE-PASS** | scripts below |

## 1. Electron pen input (do first)

**Harness** (`electron/`): `harness.ts` bundled by `build.mjs` into one self-contained `pen-latency.html` (14 KB, with the part-A `tessellateTs` renderer inside); `main.cjs` launcher; `run-pen-latency.cmd`. Electron **45.0.0** (Chromium 156.0.8078.48) from the repo's `node_modules`. The page has a normal dry canvas and a transparent `desynchronized: true` wet canvas (`getContextAttributes().desynchronized` reports true; whether the compositor really takes the low-latency path cannot be read from the page), Pointer Events on the wet canvas with `touch-action: none`, `getCoalescedEvents()` (each coalesced child becomes a stroke point), `getPredictedEvents()` (appended to the wet stroke only), and records `pointerType`, `pressure`, `tiltX`, `tiltY`, `twist`, `tangentialPressure`, `buttons`. The wet stroke is the pressure pen, tessellated by the TS renderer every frame; at pen up it is committed to the dry canvas.

**Driver** (`main.cjs --auto`): CDP `Input.dispatchMouseEvent` with `pointerType: 'pen'`, `force`, `tiltX`, `tiltY`, `twist`, replaying the first 40 strokes of `dense-page.json` (1,543 events, 1,503 moves; tilt and orientation converted to degrees) on a 240 Hz grid, sends pipelined (not awaited); a hover run first (pressure 0, no buttons). Results: `results-electron.json` (also in `results/`).

**Received vs sent** (every scenario): 1,543 of 1,543 down and move events arrived, `pointerType` pen for 100 %, **pressure error 0**, tiltX and tiltY error 0 degrees, **twist exact for 100 %** (range 212 to 243 degrees), position error 0 px. Barrel: `buttons=2` arrives as `buttons 3` (contact plus barrel). Eraser: `buttons=32` is dropped by CDP (arrives as `buttons 1`), so the Windows eraser end cannot be tested synthetically. `Input.dispatchTouchEvent` also delivers `pressure`, `tiltX/Y` and `twist` but as `pointerType: 'touch'`.

**Latency, software only** (event `timeStamp`, which for CDP events is the browser-side receive time, to the end of the draw call; real pen latency also includes the digitizer, driver, compositor and panel, none of which is measured here):

| Scenario (about 1,500 moves each) | event to handler p50/p95 | event to draw done p50 / p95 / max | draw call p50 / p95 | coalesced per move (max) | frames over 20 ms in strokes |
|---|---|---|---|---|---|
| draw in rAF, empty page | 0.2 / 0.3 | **6.0 / 12.5 / 14.2** | 0.0 / 0.2 | 4 | 28 of 491 |
| draw in the handler, empty page | 0.2 / 0.4 | **0.3 / 0.5 / 1.2** | 0.0 / 0.1 | 3 | 32 of 486 (stroke start only) |
| rAF, dense page cached as bitmap | 0.2 / 0.3 | 6.0 / 12.4 / 13.5 | 0.0 / 0.1 | 4 | 31 |
| rAF, dense page (1,525 strokes) redrawn every frame | 0.2 / 0.6 | 6.6 / 13.1 / 14.0 | **0.5 / 0.7** | 4 | 28 |
| rAF, 3,000-node DOM page | 0.2 / 0.3 | 6.4 / 12.6 / 14.6 | 0.0 / 0.1 | 4 | 31 |
| rAF, 12 ms of busy main thread per frame | 3.8 / 11.4 | 18.3 / 24.5 / 33.1 | 0.0 / 0.1 | 5 | 28 |
| handler, 12 ms of busy main thread per frame | 4.1 / 11.6 | 4.6 / 11.7 / 12.4 | 0.1 / 0.2 | 5 | 32 |
| rAF, continuous rAF loop (control) | | 6.3 / 12.8 / 14.4 | | | **0 of 469** |
| handler, continuous rAF loop | | **0.5 / 1.0 / 2.7** | | | **0 of 472** |
| control: not desynchronized | | 6.7 / 12.9 / 14.6 | | | 23 (first frame 30 ms instead of 40) |

Findings:

- **Draw in the pointer handler, not in rAF.** rAF costs the wait to the next vsync (6 ms median, 12.5 ms p95, one 75 Hz frame at most). The `desynchronized` canvas exists precisely so a handler-time draw can reach the screen without that wait. The TS renderer is not the cost: tessellating a whole wet stroke each event takes p95 0.1 to 0.4 ms, and 0.5 ms with the dense page redrawn around it. **Plan consequence:** the PD-221 wet layer draws in the handler (coalesced events plus predicted tail), with rAF only for dry-layer work.
- **A rAF loop must run while the pen hovers or draws.** The first rAF after idle is followed by a 40 ms gap (3 vsyncs) in all 40 strokes, 30 ms without `desynchronized`; with a continuous rAF loop there is no frame over 20 ms (0 of 469). Run the loop from pen-enter or hover, stop it a second after pen leave.
- **Coalescing** happens only when the main thread is slower than the input: 1 event per move in the idle scenarios mostly, 2 to 5 per move under the busy-thread scenarios (399 of 524 moves had more than one). Fidelity therefore needs `getCoalescedEvents()` on every move, always.
- **Prediction**: Chromium returned 5.1 predicted events per move on average (max 10, 92 % of moves had some), so `getPredictedEvents()` works for pen input. Whether the predicted tail helps at real pen speed is owed.
- The driver sustained the 240 Hz grid inside strokes (1,503 moves in 6.3 s); the page saw no dropped event.
- Not verified: `navigator.ink` (delegated ink trails) exists (`hasInkApi` true) and `?ink=1` requests a presenter, but its effect needs a real pen.

**Owner script, Windows pen (OWED-LIVE-PASS)** (5 minutes): from the repo root with `npm install` done, run `docs\delivery\spikes\ss4\ink\electron\run-pen-latency.cmd`. It opens a window with a white page and a live number panel. (1) Draw 20 strokes with the pen tip, then press **Save result JSON**. (2) Repeat with the barrel button held (look at `buttonsSeen`), and with the eraser end (expect `buttons` bit 32 and `button` 5). (3) Tilt the pen to the side and twist it; `tiltX`, `tiltY` and `twist` ranges in the panel must move. (4) Repeat the draw runs with `run-pen-latency.cmd --query "draw=immediate"`, then `--query "draw=immediate&dense=redraw"`, then `--query "ink=1"`. Read **event->drawDone p50/p95** (software part), **coalesced/move**, **predicted/move** and the **frame dt** line. The same page also runs in Edge or Chrome (open `pen-latency.html`). For the true photon latency use a 240 fps phone camera pointed at the pen tip and panel: count frames from tip movement to the stroke end moving; the bound to compare with is the 6 ms rAF wait vs the 0.3 ms handler-time draw measured above.

## 2. Android androidx.ink wet layer over the WebView

### 2.1 What was built (patch: `android-ink/spike-b-ink-module.patch`, 9 files, 45 KB)

A local Expo module `apps/mobile/modules/dude-devtools-ink` (`expo-module.config.json`, `android/build.gradle`, Kotlin package `expo.modules.dudedevtoolsink`, same layout as `dude-devtools-hub`; autolinked with no prebuild). `InkHostLayout` is a `FrameLayout` holding the WebView and an `androidx.ink.authoring.InProgressStrokesView` above it, clipped with `maskPath` to the container rect the page reports; View API only. `InkSpikeActivity` hosts the WebView with the `WEBVIEW_SECURITY_PROPS` lockdown (JavaScript on; DOM storage, file, content and universal access off; no mixed content; no windows; navigation to anything but `about:blank` refused; `loadDataWithBaseURL("about:blank")`; the test page has the editor's CSP shape: `default-src 'none'`, `script-src 'sha256-...'`, no `wasm-unsafe-eval`, `connect-src 'none'`) and an `addJavascriptInterface` bridge standing in for `ReactNativeWebView.postMessage`. The page (`android-ink/page.ts`, built by `build-page.mjs`) reports its container rect on layout, scroll and resize, renders dry strokes with the part-A TS renderer and acks after two animation frames. `InkRenderActivity` is the proof-3 renderer. The Expo `Module` class is a stub (name and one function); the RN view and the JS touch routing were **not** built or tested (the spike host is a plain Android activity, not an RN screen).

**Flow as built:** stylus down inside the rect (`requestUnbufferedDispatch`) starts a front-buffered wet stroke; moves add real inputs plus `MotionEventPredictor` predictions; at up Kotlin has the portable points (x, y in container CSS px, pressure, tilt, orientation, ms since down), calls `finishStroke`, and sends the JSON with `evaluateJavascript`; the page tessellates and paints the dry stroke, acks; Kotlin then calls `removeFinishedStrokes` (immediately or after a configurable delay; if the ack beats the library's own "finished" callback it waits for it). A finger or palm goes to the WebView, and is swallowed while a pen stroke is active; `TOOL_TYPE_ERASER` or `BUTTON_STYLUS_PRIMARY` at down makes an eraser stroke (no wet stroke, an event to the page).

**One design change versus PD-222 (matters):** strokes are built from `StrokeInput` objects (`startStroke(StrokeInput, Brush, Matrix)`, `addToStroke(StrokeInputBatch, id, predictedBatch)`), not from `MotionEvent` directly. `InProgressStrokesView` derives `strokeUnitLengthCm` from the matrices and the display's real `xdpi` (read from the bytecode), so a stroke in CSS px would carry 2.54/160 cm on a phone but the TS renderer (and desktop) assumes 2.54/96 cm; the pressure pen's speed and lateral-acceleration behaviours (cm per second squared) would then differ between wet and dry. With `StrokeInput` the module sets the portable unit length (2.54/96 cm) itself and passes only the stroke-to-view matrix (scale dpr, translate rect) for drawing. PD-219 should state that the portable unit length is fixed at 2.54/96 cm.

### 2.2 Toolchain (proof 2c)

| Item | Value |
|---|---|
| androidx.ink | **1.0.0** stable (artifacts `ink-authoring`, `ink-brush`, `ink-geometry`, `ink-rendering`, `ink-strokes`, `ink-nativeloader`, all `-android` variants resolved by Gradle; `1.1.0-alpha01` to `alpha13` also exist; not used) |
| companion | `androidx.input:input-motionprediction:1.0.0` |
| Kotlin | the repo's Kotlin Gradle plugin, stdlib resolved to **2.1.20** (ink 1.0.0 declares 2.0.21 and is forced up with no conflict; Gradle itself bundles 2.2.21) |
| AGP / Gradle | AGP 8.12.0 (`~/.gradle` cache), Gradle 9.3.1, JDK 17 (Android Studio jbr), `compileSdk` 36, `minSdk` 29 (the ink libraries declare minSdk 23) |
| Compose | **not needed**: the module has no Compose plugin, `dependencies --configuration debugRuntimeClasspath` lists zero `compose` entries; only the `-compose` artifacts, which are not used, would pull it |
| Build | `./gradlew :app:assembleDebug -PreactNativeArchitectures=x86_64`: first build 69 s, then 11 s per module edit |
| Size | `libink.so` per ABI: arm64-v8a 1,268,384 B (515,718 deflated), armeabi-v7a 762,536 (403,708), x86 1,400,812 (562,171), x86_64 1,282,408 (525,352). Library jars before R8: brush 324 KB, authoring 235 KB, geometry 119 KB, rendering 84 KB, strokes 35 KB. **A release APK was not built with and without the module** (memory was short, the machine ran the PDF spike too), so the exact release delta is OWED; an arm64-only user pays about 0.5 MB deflated (1.27 MB installed) for the native library plus the minified share of about 0.8 MB of jars |

Bugs met while building (for the production module): `real.isEmpty` is a function (`isEmpty()`); the shell cannot start a non-exported activity (the spike activities were exported, spike only); Git Bash rewrites `/sdcard` paths (`MSYS_NO_PATHCONV=1`); an older DUDE debug build with another signature was on the emulator and had to be uninstalled.

### 2.3 Handoff measurement (Pixel_8_Pro_API_35 emulator, x86_64, swiftshader, 3.0 dpr; own emulator at port 5580)

Driver: the first 30 fixture strokes (up to 66 points) replayed as `TOOL_TYPE_STYLUS` `MotionEvent`s with pressure, tilt and orientation, 240 Hz timing, through `dispatchTouchEvent` (so the real wet/handoff code runs; the Android input dispatcher is bypassed for these), 500 ms between strokes. Real dispatcher sanity: `adb shell input stylus swipe` strokes inside the rect produced the dry strokes at the right place (screenshot checked), and a following `input touchscreen swipe` scrolled the page with the strokes. Colour trick for probing: wet red, dry blue. Two independent captures: (a) `PixelCopy` of the stroke's box in a loop, 3 in flight, median sample spacing 2.1 ms (but up to 40 to 90 ms stalls around the transition); (b) `screenrecord` mp4 decoded in Docker with the frame presentation times, 221 frames for 14 strokes (display frames are produced at about 25 fps median on this emulator).

| Measure | Result |
|---|---|
| Stroke finish to dry painted (page, after 2 rAFs; epoch clocks) | p50 **77 ms**, p95 145, max 157 (30 strokes; second run with a 60 ms removal delay p50 58, p95 96) |
| Bridge: up to page receive | 6 to 28 ms (JSON 0.6 to 3.3 KB per stroke) |
| Stroke finish to dry visible in a capture | p50 199 ms, p95 281 (PixelCopy); includes the WebView-to-screen pipeline and the emulator's frame cadence |
| Wet visible during the pen-down phase in a capture | **0 of 27 strokes (PixelCopy) and no progressive growth in the video**: the front-buffered layer is not in either capture, or the emulator does not show it; both are plausible and they cannot be told apart here |
| Wet then dry, no neither-frame (video, 7 strokes where a wet frame was captured) | sequence `WD` 7 of 7: 0 gap frames, 0 double frames; last wet to first dry frame 31 to 90 ms |
| Neither-visible samples (PixelCopy, removal at ack) | 1 stroke of 27 had 3 samples (4 ms) with no ink; 0 with a 60 ms delay |
| Both visible (PixelCopy) | 1 of 27 strokes (3 samples) at delay 0; 3 of 27 (9 samples) at delay 60 ms; the geometry is the same, the red copy simply covers the blue one |
| Palm rejection, eraser | 10 of 10 finger events dropped during pen strokes, strokes unchanged; eraser button 3 of 3 |
| Jump (wet vs dry position) | none seen: the blue stroke overlaps where the red one was (centroids compared only where both were present) |

**Verdict: PARTIAL.** The mechanism (wet stroke, native-to-portable conversion, bridge, dry render, ack, removal, scroll-following rect, palm and eraser handling) works end to end with the repo toolchain, and in every capture the stroke goes from the wet layer to the dry layer with no frame of absence and no doubled frame beyond a one-frame overlap. The proof that the wet stroke is visible and smooth during the stroke, and that the swap is not visible, needs a real display: **OWED-LIVE-PASS** on the S25 Ultra. The sampling limits are real: the video's frame spacing near the swap was 30 to 90 ms, so a one-frame (16 ms) gap would be hidden between two captured frames.

**Handoff design recommendations from the run:** (1) keep the wet copy until the page acks, and remove it a short delay later (start at 33 ms, tune on the S25); (2) the library's finished callback fired for 30 of 30 strokes after the up (`handoffDebounceTimeMs` default 0); (3) ack after two rAFs is the right trigger (the first is before the frame with the pixels); (4) the whole path from up to dry on screen is about 60 to 200 ms on an emulator, so the editor must keep accepting new strokes during the handoff (the replay with 500 ms gaps hid this: test rapid strokes on the device).

## 3. Android reference renders and PD-220

`InkRenderActivity` builds each fixture stroke as an androidx.ink `Stroke` (`StockBrushes.pressurePen()`, `marker()`, `highlighter()`, the stroke's size and colour, epsilon min(0.1, 0.25 size), inputs with `strokeUnitLengthCm` 2.54/96 and the fixture's pressure, tilt and orientation), draws it with `CanvasStrokeRenderer.create()` (the mesh renderer on API 34+) on a white 1 px = 1 unit view of the fixture size, captured with `PixelCopy`. Build/draw time on the emulator: dense page 393 ms to build 1,525 strokes and 158 ms to draw. PNGs are in `android-renders/` (git-ignored, regenerable). `node diff.mjs` (bar: mismatch at most 5 % of ink pixels and ink-mass difference at most 5 %, pixelmatch 0.1) and `node diff-edge.mjs 1`:

| Fixture | TS vs Android mismatch / ink-mass | explained by 1 px shift | WASM (C++ core at HEAD) vs Android mismatch / ink-mass |
|---|---|---|---|
| dense-page | **3.74 %** / 0.55 % | 96.8 % | 3.82 % / 2.04 % |
| highlighter | **3.82 %** / 0.15 % | 97.3 % | 3.65 % / 1.26 % |
| shapes | **3.20 %** / 0.09 % | 99.7 % | 3.23 % / 0.57 % |
| heavy-hand | **1.67 %** / 0.67 % | 97.4 % | 1.69 % / 1.39 % |
| note20-p0 | **3.64 %** / 0.55 % | 97.9 % | 3.70 % / 2.08 % |

Ink centroids differ by at most 0.25 px; all 15 pairs pass. The mismatch is the same for the TS port and the WASM build against Android, so it is the rasteriser (Android's mesh anti-aliasing vs resvg), not geometry. Android here is `jetpack-1.0.0` and the WASM reference was built from `google/ink` HEAD (part A), so the match also shows the stock-brush constants did not move between them.

**PD-220 decision: the TypeScript port is the one dry renderer on every surface** (web, Electron, the Android WebView bundle, the Hub for exports). It passes the visual-diff bar against Android with margin (largest mismatch 3.8 % of 5 %, largest ink-mass difference 0.67 % of 5 %), is 3.8 KB minified with no async init, and needs no CSP change (the Android editor WebView has no `'wasm-unsafe-eval'`; the WASM route would need that token plus about 630 KB of inlined bytes). **The C++-to-WASM build is kept as a script, not shipped, as the CI visual oracle** (it needs the Docker emsdk image, 45 s). The fallback of part A (build the wrapper from the Android library's exact tag and loosen the CSP) is not needed. Not covered, to be tracked as test debt: the API 29 to 33 path renderer (`CanvasStrokeRenderer.create(forcePathRendering = true)` is in the activity but was not run), the prediction fade-out and the highlighter end-opacity bump (not ported), and a diff with a real S Pen capture.

## 4. Owed live passes

**S25 Ultra (OWED-LIVE-PASS), about 15 minutes.** Install a debug build with the module from `spike-b-ink-module.patch` (`git apply` it, `npm run mobile:prebuild`, `./gradlew :app:assembleDebug`), then:

1. `adb push` `android-ink/.tmp/replay.json` (`node android-ink/make-replay.mjs <serial> <pkg>` makes and pushes it) and the fixtures to `/sdcard/Android/data/<pkg>/files/`.
2. Handoff by eye: start `adb shell am start -n <pkg>/expo.modules.dudedevtoolsink.InkSpikeActivity --es mode interactive --ez colors true --ef size 5`, write quickly with the S Pen (letters, fast scribbles, then a fast sequence of short strokes). The wet stroke is red and the dry one blue: any flash of white where the stroke was, any red-blue doubling at the end of a stroke, or a stroke that moves, is a fail. Repeat with `--ei delay 33` and `--ei delay 66`, and without `--ez colors true` (both black) as the real look.
3. Handoff by numbers: `./run-record.sh <serial> s25 --ei n 30 --ei gap 150 --ei delay 33 --ef size 5` (needs Docker for `analyze-video.mjs`), or `./run-handoff.sh <serial> s25 --ei n 30 --ez probe true`; keep `gap` small (150 ms) to stress strokes arriving during a handoff. Read `up to dry painted`, gap frames, double frames.
4. Latency: 240 fps camera on the pen tip and screen, or `InProgressStrokesView.latencyDataCallback`; compare the wet stroke's lag with Samsung Notes and with the same page without the wet layer.
5. S Pen side button: hold it and draw: no wet stroke, the eraser event is logged (`eraser down`); then check the temporary-eraser flow once the editor exists. Also an S Pen hover (`ACTION_HOVER_MOVE`) for the rAF-loop trigger.
6. Palm: rest the hand on the screen while writing, then two-finger pan and pinch; confirm the page still scrolls with a finger and the palm never inks.
7. Scroll and zoom of the page while strokes exist (the rect follows; the page was scrolled once in this spike, pinch zoom was not).

**Windows pen:** the script in section 1.

## What was not done, and why

- **Real devices and pens** (S25 Ultra, Tab, Windows pen): not available to this run; every claim above is emulator or synthetic CDP and is marked so.
- **The front-buffered wet stroke on an emulator**: not observable (section 2.3), so the flicker proof is incomplete by construction.
- **RN integration**: no ExpoView, no JS screen, no touch routing through the React Native root view; production must put the wet view and the WebView in one native container, or prove the touch hand-off between sibling RN views.
- **Release APK size delta, R8 and the privacy tests**: not run; `libink.so` adds no permission or component by itself (the module manifest added only two spike activities, which production must not ship), but the exact-manifest test must be rerun with the real module.
- **Highlighter and marker wet strokes on Android** were drawn only through the render activity (dry reference), not through the wet layer; the wet run used the pressure pen.
- **`input stylus` with real pressure**: `adb input stylus` sends constant pressure, so pressure came from the in-process synthetic driver only.

## Files

- `electron/`: `harness.ts`, `template.html`, `build.mjs`, `pen-latency.html` (built), `main.cjs`, `run-pen-latency.cmd`, `results-electron.json`.
- `android-ink/`: `page.ts`, `build-page.mjs`, `make-replay.mjs`, `run-handoff.sh`, `run-record.sh`, `analyze-handoff.mjs`, `analyze-probe.mjs`, `analyze-video.mjs`, `spike-b-ink-module.patch`; `pulled/` (git-ignored: videos, raw metrics).
- `diff-edge.mjs`; `results/` (`diff-summary.json`, `diff-edge.txt`, `results-electron.json`, `android/` analysis JSON); `android-renders/*.png` (git-ignored, regenerable with the patch).
