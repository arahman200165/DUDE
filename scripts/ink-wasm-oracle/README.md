# Ink WASM visual oracle

A script, not a dependency. It builds the open-source C++ stroke core that `androidx.ink` wraps (google/ink, Apache-2.0) to WASM in Docker, and diffs its renders against the TypeScript brush port in `packages/savesphere-ink` (PD-220). It is not wired into `npm test`, CI or any bundle, and the built binary is never committed or shipped (the Android editor's CSP forbids WASM, and the TypeScript port needs none).

## When to run it

- after any change to `packages/savesphere-ink/src/brushes.ts` or `tessellate.ts`;
- on every `androidx.ink` upgrade (the oracle must come from the same version as the Android library: at the `jetpack-1.0.0` tag the stock brushes are Kotlin, and the pinned commit below is `google/ink` HEAD of 2026-12-10, which matched Android 1.0.0 in the Milestone 963 spike).

## Run

```sh
npm run build:packages                                   # the diff imports packages/savesphere-ink/dist
sh scripts/ink-wasm-oracle/run-docker.sh                 # clones the pinned sources into .work/ and builds (about 45 s, needs Docker)
npm install --prefix scripts/ink-wasm-oracle/.work @resvg/resvg-js pixelmatch pngjs   # raster libraries, kept out of the repository's dependencies
node scripts/ink-wasm-oracle/diff.mjs --ablation
```

Output goes to `.work/diff/` (PNGs and `summary.json`; `.work/` is git-ignored). Options: `--strokes file.json` (an array of `{brush, size, color, points}` captures, for example from a real S Pen), `--wasm`, `--modules`, `--out`, `--scale`.

Pass bar: mismatched pixels at most 5 % of ink pixels and ink-mass difference at most 5 %, at pixelmatch threshold 0.1. The exit code is 1 when a set fails. `--ablation` also renders with the pressure pen's lateral-acceleration sign flipped, to show how far the metric moves.

## Notes

- Pinned sources (see `run-docker.sh`): `google/ink` `cee9a3d5`, Abseil `1e3b29b4`, libtess2 `8dbd6483`. The build is plain CMake plus Emscripten (no Bazel), 474 KB wasm.
- The built-in stroke set is a seeded smoke test of the three stock brushes. It is gentler than the spike's dense handwriting page, so the ablation moves the pen metric less (about 1.7 % to 3.8 % here). A real capture through `--strokes` is the stronger check.
- Not covered, tracked as test debt in PD-220: the API 29 to 33 path renderer, the prediction fade-out, the highlighter's end-opacity bump (not ported, the likely source of the highlighter's ink-mass difference) and a diff against a real S Pen capture.
- Licences: google/ink is Apache-2.0 (see the repository `NOTICE`). The oracle's `CMakeLists.txt` and `ink_wasm.cc` are ours.
