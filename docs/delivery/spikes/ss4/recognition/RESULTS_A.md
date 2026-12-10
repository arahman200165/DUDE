# 32-SS4 Milestone 964 part A: Windows recognition engines

Date: 2026-12-10. Spike folder: `docs/delivery/spikes/ss4/recognition/` (own `package.json`; `node_modules/`, `build/`, generated images and stroke JSON are git-ignored; nothing outside this folder was modified, nothing committed). Part B (Tesseract, PDF page rendering, ML Kit, Samsung Notes vector recovery, thresholds) is in [RESULTS_B.md](RESULTS_B.md).

## Environment

| Item | Value |
|---|---|
| Windows | Windows 11 Pro, NT 10.0.26300.10248 (display version 26H2) |
| Toolchain | Visual Studio Build Tools 2022 17.14.39, MSVC toolset 14.44.35207 (`cl` 19.44.35228 x64), Windows SDK 10.0.26100.0, found with `vswhere` + `vcvars64.bat` exactly as `scripts/build-network-helper.ps1` does |
| Flags | `/std:c++20 /EHsc /O2 /W4`, link `windowsapp.lib ole32.lib` (plus `shell32`, `psapi` by pragma). Zero warnings. Output `build/recognizer-spike.exe`, 391 KB |
| OCR languages present | `en-GB`, `en-US`; `OcrEngine.MaxImageDimension` = 10 000 |
| Ink recognizers present | Microsoft English (US), (UK), (India), (Australia), (Canada) Handwriting Recognizer |
| Node / libraries (corpus only) | Node v24.21.0, `@napi-rs/canvas` 1.2.1, `hersheytext` 2.0.0 |
| This shell | NOT elevated: `net session` returns system error 5, integrity level Medium (S-1-16-8192) |

## Verdict table

| # | Proof | Verdict | Key numbers |
|---|---|---|---|
| 1 | `Windows.Media.Ocr` from a C++/WinRT Win32 console helper, English pack present, interactive session | PASS | printed 300 DPI: CER 0.2%, WER 1.3%, word recall 99.7%; 82 ms engine, 126 ms process wall per Letter page |
| 2 | Windows ink recognizer from the same plain Win32 process | PASS: BOTH `InkAnalyzer` and `InkRecognizerContainer` work | Hershey script strokes (scripts, cursive): CER 0.3% to 1.7%; print strokes: recognizer 0.3%, analyzer 5.3%; 0.23 to 0.65 s per stroke set |
| 3 | Same helper under the Hub service account, outside an interactive session | **PARTIAL** (owner run, 2026-12-10) | `NT AUTHORITY\LOCAL SERVICE`, Session 0, non-interactive: 7 of 7 commands PASS. The virtual service account context never reached the probe (a harness defect, now fixed); its re-run is owed |
| 4 | Image-bomb guard (prototype for PD-236) | PASS | header sniff 0.00 ms and 7.7 MB peak working set for a 40 000 x 40 000 PNG, a 65 000 x 65 000 JPEG header and 9 000 x 9 000 / 12 000 x 3 000 PNGs; without the guard the 9 000 x 9 000 PNG (9.9 KB on disk) cost 882 MB and 0.6 s |
| 5 | Corpus, CER/WER harness, per-engine thresholds | PASS (with proxy caveats below) | 46 samples (6 printed, 4 photographed, 3 low-res, 9 handwriting-font images, 12 stroke sets, 12 stroke sets rendered to PNG), 58 recognition runs (each stroke set through both ink APIs), 3 repeats each for timing |

Net for PD-217: the Windows recognition engines are viable on this machine. The go/no-go still hangs on proof 3, which only the owner can run. Three plan changes already follow from what was measured (see "Plan changes").

## The helper prototype

`native/recognizer-spike.cpp` (`build.ps1` builds it). Commands:

- `info`: OCR languages, `MaxImageDimension`, installed ink recognizers.
- `ocr <image> [--max-dim N --max-pixels N --max-bytes N --no-guard --scale F]`: reads the file, sniffs PNG/JPEG/BMP/GIF dimensions from the raw header, refuses oversize input before any decoder runs, then `BitmapDecoder` (WIC) to Bgra8 `SoftwareBitmap`, then `OcrEngine::TryCreateFromLanguage(en-US)`. Prints `{text, lines:[{text, words:[{text,bbox}]}], timingMs, peakWorkingSetMB}`. Guard defaults: 10 000 per side, 40 megapixels, 50 MiB file.
- `ink <strokes.json> [--mode analyzer|recognizer|both]`: builds `InkStroke`s with `InkStrokeBuilder::CreateStrokeFromInkPoints` from `{x,y,p,t}` points (pressure and timestamps kept), then recognizes with `InkAnalyzer` (lines, words, alternates, bounding boxes) and/or `InkRecognizerContainer::RecognizeAsync` (text candidates).
- Errors are JSON `{ok:false, code, error}` with a non-zero exit code. Nothing is written to disk.

**Which API works from a plain Win32 console process:** both, with no packaged identity, no window, no UI thread (`init_apartment(multi_threaded)` and blocking `.get()` on the main thread). Stroke-ID spans (`InkAnalysisNode::GetStrokeIds`) were not prototyped.

### Findings the plan must absorb

1. **The ink recognizers need `%CommonProgramFiles%` in the process environment.** With the Hub-style allowlisted environment (only `SystemRoot`, `windir`, `TEMP`, `TMP`) `InkRecognizerContainer` fails with "TabletPC inking error code. There are no handwriting recognizers registered", and `InkAnalyzer` **access-violates** (exit 0xC0000005) instead of returning an error. Found by greedy bisection of a 97-variable environment: `CommonProgramFiles` (or `CommonProgramW6432`) alone restores it, 5 of 5 for each API; `ProgramFiles` does not. The prototype now restores the variable from `SHGetKnownFolderPath(FOLDERID_ProgramFilesCommon)` when it is missing and checks that at least one recognizer is registered before touching `InkAnalyzer`. After that, the scrubbed environment passes all 7 commands (`clean-env-check.mjs`). The "no recognizers" refusal path itself is not exercised (the restore makes it unreachable here).
2. **One ink API per process.** Before a fix, running `InkAnalyzer` and then a first `InkRecognizerContainer` in the same process crashed intermittently (heap corruption `0xC0000374` and segmentation faults: 4 of 10, 10 of 20 and 14 of 20 runs on one sample). Each API alone: 0 of 20 on that sample and 0 of 120 across the corpus. After the prototype constructed the recognizer container first (the recognizer-presence check) and used a fresh `InkStrokeContainer` per API, `both` mode was also 0 of 120. The root cause was not established, so the production helper should spawn one API per process (the Hub spawns per job anyway) and treat any non-zero exit as "engine unavailable" rather than rely on the ordering.
3. **A cheap, safe image-bomb guard exists.** Header sniffing on the raw bytes costs under 10 microseconds. The WIC decoder's `PixelWidth/Height` is a second check that also allocates no pixel buffer. A 9.9 KB PNG declaring 9 000 x 9 000 pixels, with no guard, allocates 882 MB and takes 0.6 s; the 40 000 x 40 000 one (194 KB on disk, 6.4 GB as BGRA) was only run with the guard, deliberately. `OcrEngine` itself refuses anything over `MaxImageDimension` (10 000) but only after decoding.
4. **Upscaling does not help.** Photographed and handwriting-image OCR at 1.5x and 2x (Fant) gave CER 35.6 / 33.4% (photos) and 41.5 / 42.2% (handwriting images) against 36.2% and 41.4% at 1x. Do not add an upscale step for those classes.

## Corpus (`corpus/`)

Everything is regenerated deterministically (seeded PRNG): `npm install`, `node corpus/generate.mjs`, `node corpus/render-strokes.mjs`, `node corpus/gen-bombs.mjs`. A `<sample>.txt` ground truth sits next to every sample and is committed; generated PNG/JPEG and stroke JSON are git-ignored (13 MB). The text is original prose written for this spike.

- **printed** (6, Letter at 300 DPI, 2 paragraphs each): Arial 11 pt, Times New Roman 11 pt, Georgia 14 pt, Calibri 9 pt, Verdana 11 pt, Courier New 10 pt.
- **photographed** (4 JPEGs): homography (rotation -5 to +5 degrees plus corner perspective jitter), box-blur 1 to 2 px, uneven lighting (gradient, vignette, shadow band), Gaussian noise 5 to 12, JPEG quality 70 to 35, on a desk-coloured background. Names `photo-a-mild`, `-b-moderate`, `-c-rough`, `-d-skew5`.
- **low-res** (3 PNGs): a printed page downsampled to 150, 100 and 72 DPI.
- **handwriting images** (9): English text in Caveat, Indie Flower (both OFL 1.1) and Homemade Apple (**Apache 2.0**, not OFL; its licence text is kept) with per-word baseline and rotation jitter; plain, ruled and cream/blue-ink variants. Fonts and licence files are in `corpus/fonts/`. **This is a PROXY for handwriting: font glyphs are regular and consistent, real handwriting is harder for some engines and easier for others. These numbers do not predict real handwriting.**
- **stroke sets** (12 JSON, `{x, y, p, t}` at 133 Hz, 0.05 to 1.0 pressure bell per stroke, per-glyph jitter and rotation): words, a sentence and a 4-line note each in Hershey `scripts`, `scriptc`, `cursive` (joined strokes, per word) and `futural` (print, one stroke per glyph path). Hershey fonts are public domain (JSON via `hersheytext`, MIT wrapper). Also a **PROXY**: idealised single-stroke geometry, no hesitation, no real pressure or speed profile. `scriptc` is the ornate "complex script" face and is a stress case, not a realistic hand.
- **stroke sets rendered to PNG** (12): the same strokes drawn as a bitmap (the Hub fallback path of PD-224), then OCR'd.
- **bombs** (4, git-ignored): see proof 4.

## Results (interactive session; `node run.mjs --reps 3`, `node score.mjs`)

CER and WER are Levenshtein over whitespace-collapsed text, "strict" counts case and punctuation, "loose" lower-cases and strips punctuation (what search sees). Word recall is the share of reference words found in the output, order ignored. Engine ms is the time inside the recognize call; wall ms is the median of 3 whole-process runs (process start, decode, engine creation, recognition).

| Engine | Class | n | CER strict | WER strict | CER loose | word recall | engine ms | wall ms |
|---|---|---|---|---|---|---|---|---|
| ocr | printed 300 DPI | 6 | 0.2% | 1.3% | 0.1% | 99.7% | 82 | 126 |
| ocr | low-res (150, 100, 72 DPI) | 3 | 0.4% | 1.6% | 0.5% | 98.8% | 28 | 58 |
| ocr | photographed | 4 | 36.2% | 46.2% | 35.6% | 56.4% | 108 | 168 |
| ocr | handwriting-font images (proxy) | 9 | 41.4% | 56.2% | 39.5% | 45.0% | 27 | 59 |
| ocr | strokes rendered to PNG | 12 | 63.7% | 75.0% | 61.1% | 25.9% | 39 | 71 |
| ink-recognizer | strokes: scripts | 3 | 0.3% | 1.8% | 0.3% | 98.2% | 309 | 592 |
| ink-recognizer | strokes: cursive | 3 | 0.7% | 1.8% | 0.7% | 98.2% | 285 | 551 |
| ink-recognizer | strokes: futural (print) | 3 | 0.3% | 3.5% | 0.3% | 98.2% | 234 | 467 |
| ink-recognizer | strokes: scriptc (stress) | 3 | 43.7% | 76.3% | 42.7% | 27.2% | 649 | 889 |
| ink-analyzer | strokes: scripts | 3 | 0.3% | 1.8% | 0.3% | 98.2% | 270 | 505 |
| ink-analyzer | strokes: cursive | 3 | 1.7% | 8.8% | 1.7% | 94.7% | 285 | 519 |
| ink-analyzer | strokes: futural (print) | 3 | 5.3% | 12.3% | 4.3% | 91.2% | 305 | 562 |
| ink-analyzer | strokes: scriptc (stress) | 3 | 91.3% | 117.1% | 88.2% | 11.8% | 589 | 908 |

Detail worth knowing (full per-sample tables are in `results/interactive/summary.md`):

- **Printed:** every font 0.0% to 0.7% CER; Courier 10 pt and Times 11 pt are the worst (WER 3.7 to 3.8%).
- **Low-res:** 150 DPI 0.0%, 100 DPI 0.8%, 72 DPI 0.5%. Windows OCR is robust to resolution on clean text; it is not robust to blur plus noise.
- **Photographed** varies by variant: mild (3 degrees, light blur, JPEG 70) 1.6%; skew 5 degrees 18.5%; moderate (-5 degrees, perspective, JPEG 55) 25.7%; rough (blur 2, noise 12, JPEG 35, about 130 DPI-equivalent) 99.0% (recall 0%, a total miss). The rough variant is below the engine's capability; Tesseract's number on the same file is a part B figure.
- **Handwriting images:** font-dependent: Indie Flower 9.8% CER, Caveat 30.6%, Homemade Apple (connected cursive) 83.8%. Windows OCR is a printed-text engine; do not use it as a handwriting engine.
- **Strokes to PNG then OCR:** Hershey print `futural` 0.0% (the Hub fallback of PD-224 works for block print); cursive faces 82% to 89%.
- **Ink APIs:** `InkRecognizerContainer` is the better text engine (lower CER on 3 of 4 classes, on print 0.3% against 5.3%). `InkAnalyzer` also returns lines, words, alternates and boxes, but on the 4-line print note it split `milk` and `two apples` into stray fragments (CER 16.0% on that sample). Both read joined cursive Hershey `scripts` at 0.3%.
- **Timing:** OCR 82 ms inside the engine and about 125 ms per process for a 2550 x 3300 page (peak working set 105 MB); a stroke set of 55 to 146 strokes (5 000 to 10 500 points) takes 0.23 to 0.65 s inside the engine and 0.47 to 0.89 s per process. Process start and decode account for about 40 ms of the gap between engine and wall time; engine creation itself was 3.6 ms.

### Thresholds proposed for the Track C suite

These are set at roughly 2x the measured value (rounded), on the synthetic corpus only; the suite should re-derive the handwriting rows from real exports (PD-231, part B) before treating them as product claims.

| Class | Engine | Gate |
|---|---|---|
| Printed 300 DPI, 9 to 14 pt | Windows OCR | CER at most 2%, WER at most 5%, word recall at least 97% |
| Low-res clean text (72 to 150 DPI) | Windows OCR | CER at most 2%, word recall at least 95% |
| Mild phone photo (about 3 degrees, light blur, JPEG 70) | Windows OCR | CER at most 5%; the harder variants are recorded, not gated: 18 to 99% |
| Handwriting-style images | Windows OCR | no gate, recorded only (10 to 84%): it is not the handwriting path |
| Joined and print stroke sets | `InkRecognizerContainer` | CER at most 2%, WER at most 5% on the `scripts`, `cursive` and `futural` sets |
| Block-print strokes rendered to PNG (Hub fallback) | Windows OCR | CER at most 2%; cursive rendered to PNG: no gate (82 to 89%) |

## Proof 3: the service account (PARTIAL: LOCAL SERVICE passes, the virtual-account re-run is owed)

**How the Hub service runs** (read only, `Win32_Service` and the install folder): service name `DudeDevToolsHub`, display name "DUDE-DevTools Hub", WinSW wrapper `C:\Program Files\DUDE-DevTools Hub\DudeDevToolsHub.exe`, `StartName` = **`NT SERVICE\DudeDevToolsHub`** (a virtual service account; the WinSW XML has no `<serviceaccount>`), automatic delayed start, currently Running. `sc qc DudeHub` does not exist because the service name is `DudeDevToolsHub`.

**Why it is blocked:** creating a temporary service or scheduled task as another account needs administrator rights. This shell is a Medium-integrity, non-elevated session (`net session` fails with system error 5), so by instruction no bypass was attempted, and the installed service was not touched. `Get-WindowsCapability -Online` also needs elevation; the OCR packs were read through `OcrEngine.AvailableRecognizerLanguages` instead.

**What the owner runs**, in an elevated PowerShell (Run as administrator):

```
powershell -NoProfile -ExecutionPolicy Bypass -File "C:\Projects\DUDE\docs\delivery\spikes\ss4\recognition\run-as-service.ps1"
```

(The build and corpus must exist: `build\recognizer-spike.exe` is already built; if the corpus was cleaned run `node corpus\generate.mjs` first.) The script:

1. stages `recognizer-spike.exe`, `probe.ps1` and 4 samples in a new `%ProgramData%\DudeSpikeRecognizer-<id>` folder;
2. context `service`: creates a **temporary Windows service** `DudeSpikeProbe<id>` whose account is its own virtual service account `NT SERVICE\DudeSpikeProbe<id>`, the same account type, logon type (service logon, Session 0, non-interactive) and profile situation as `NT SERVICE\DudeDevToolsHub`. Like the Hub it is a WinSW 2.x wrapper (a copy of the installed `DudeDevToolsHub.exe`, only read) whose child is `powershell.exe` running `probe.ps1`, with the account set by `sc config obj=` as `apps/hub/src/service/install.ts` does. (The first version registered `powershell.exe` itself as the service binary; see the owner run below.)
3. context `localservice`: a **temporary scheduled task** as `NT AUTHORITY\LOCAL SERVICE` (service logon), a second comparable context;
4. in each, `probe.ps1` records the account, SID, session id and `UserInteractive`, then runs `info`, `ocr` on a printed page and a photo, and `ink` (analyzer and recognizer, separate processes) on a joined-script sentence and a print note, writing JSON to `results\svc-<context>\` (`context.json`, `summary.json`, one file per command, with stdout, stderr and exit code);
5. a `finally` block deletes the temporary service, the temporary task and the staging folder, and the script prints a table and writes `results\svc-overall.json`.

Pass criterion: in both contexts `context.json` shows `sessionId` 0, `userInteractive` false and the expected account, and `summary.json` has `ok: true` for all 7 commands with the OCR text near the reference. Likely failure points, in order: the English OCR pack or handwriting recognizers not visible to a service profile (look for `engine-unavailable` or `no-ink-recognizers`), and the staging folder ACL. Please send back `results\svc-overall.json` and the two `summary.json` files.

**Owner run, 2026-12-10** (elevated PowerShell, the first version of the script):

| Context | Account | Session | Result |
|---|---|---|---|
| `localservice` (scheduled task, service logon) | `NT AUTHORITY\LOCAL SERVICE` | 0, `userInteractive` false | **7 of 7 `ok=True`** |
| `service` (temporary service, virtual account) | not reached | not reached | **no result**: the probe never wrote `context.json` |

`localservice` timings and text: `info` 4,957 ms (first start in that profile); `ocr` printed 637 ms and photo 339 ms, both the reference sentence (the photo with the same `quarterty` slip as the interactive run); `ink` analyzer sentence 7,728 ms (cold) and recognizer sentence 387 ms, both "Meet me at the station at noon"; multiline 570 ms (analyzer) and 571 ms (recognizer), the same text as the interactive run. So the English OCR pack and the handwriting recognizers **are** visible from a service logon in Session 0 with a service profile, which was the main risk.

Why `service` failed: the System log has event 7045 (installed), 7009 ("A timeout was reached (30000 milliseconds) while waiting for the DudeSpikeProbe… service to connect") and 7000 (failed to start, no timely response). A bare `powershell.exe` never calls the service dispatcher, and the Service Control Manager ended it at 30 s before the probe wrote anything. This is a defect in the harness, not a recognizer finding. The script now wraps the probe in WinSW exactly as the Hub is wrapped. **Owed:** re-run only that context, elevated: `powershell -NoProfile -ExecutionPolicy Bypass -File "C:\Projects\DUDE\docs\delivery\spikes\ss4\recognition\run-as-service.ps1" -Contexts service`. The virtual account differs from LOCAL SERVICE in its SID and profile, not in session or logon type, so a pass is expected.

**What was run before the owner run (does NOT prove it):**

- `run-as-service.ps1 -Contexts self`: the same probe as the current user, Session 1, interactive: all 7 commands `ok=True`. This only checks the script and probe.
- `clean-env-check.mjs`: helper spawned with an allowlisted environment (`SystemRoot`, `windir`, `TEMP`, `TMP` only), no console window, closed stdin, scratch working directory: all 7 commands exit 0, `ok` true. This is still the interactive logon session with a loaded profile, so it says nothing about Session 0, service logon or the service profile. It did expose finding 1 above.

## Plan changes and carry-forward

1. **PD-229 (helper spawn):** the allowlisted environment must carry `CommonProgramFiles` (or the helper must restore it as the prototype does); add "at least one ink recognizer registered" to the helper's startup checks and report the refusal as a distinct reason ("handwriting language feature missing"); treat a non-zero or access-violation exit as "engine unavailable" and fall back.
2. **PD-229 / PD-224 (engine choice for ink):** use `InkRecognizerContainer` as the text engine and one API per process. `InkAnalyzer` only if the record needs line and stroke-ID spans, after a stroke-ID prototype.
3. **PD-236 (image limits):** specify a header check on raw bytes first (limits used: 10 000 per side, 40 megapixels, 50 MiB), with the decoder-reported size as a second check; the cost is negligible and the prototype refused all four hostile files at 7.7 MB peak.
4. **PD-224 Hub fallback on Linux or Docker:** rendering strokes to PNG for OCR is only sensible for block print; document it, and keep the record's `engine` field honest.
5. **Owed:** proof 3 (owner, elevated); real pen strokes and real handwriting (the corpus is synthetic proxies); `Language.OCR`/`Language.Handwriting` capability state on a fresh machine; stroke-ID span extraction; part B items (Tesseract in the SEA/Docker, ML Kit on the S25 Ultra, Samsung Notes recovery).

## Files

`build.ps1`, `native/recognizer-spike.cpp`, `run.mjs`, `score.mjs`, `stability.mjs`, `clean-env-check.mjs`, `probe.ps1`, `run-as-service.ps1`, `corpus/generate.mjs`, `corpus/render-strokes.mjs`, `corpus/gen-bombs.mjs`, `corpus/fonts/` (fonts, licences, `hershey-subset.json`), per-sample `.txt` ground truth, `results/interactive/` (per-sample helper JSON, `summary.md`, `summary.json`), `results/ocr-scale-1.5/`, `results/ocr-scale-2/`, `results/bomb-guard.jsonl`, `results/clean-env.json`.
