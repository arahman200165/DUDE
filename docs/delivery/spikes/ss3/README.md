# Phase 32-SS3 spikes (Milestones 890 to 892)

This folder is **throwaway evidence** for the go/no-go recorded in [PD-181](../../PHASE32SS3_PLAN.md#pd-181--sequencing-decisions-spikes-with-a-gono-go-then-three-gated-tracks). It is not part of the build and is not linted, tested or type-checked by any gate (`npm run lint`, `npm test` and the rest never read it). The hub and mail spikes have their own `package.json` and are not npm workspaces; their `node_modules`, `bin/` and generated fixtures are git-ignored. Production code is written fresh at the milestones named in the plan, using the prototypes as a starting point.

Each spike's results, with the numbers, are in its `RESULTS` file. Nothing here was run against a live Cloudflare, Microsoft or real-mail account; the owed live passes are listed in the plan's Milestone 892 entry.

| Spike | Results | Reproduce |
|---|---|---|
| Android part A: share intake, widget, tile, merged manifest | [android/RESULTS_A.md](android/RESULTS_A.md) | Apply the patches (below), then build and drive an emulator as the results file describes (JDK 17, a throwaway signing keystore and placeholder `DUDE_ANDROID_*` variables, a Gradle init script that makes the release variant debuggable; none of that is in the repo). |
| Android part B: WorkManager upload, streaming transport | [android/RESULTS_B.md](android/RESULTS_B.md) | Same build, plus the fake Hub: `node android/fake-hub/fake-hub.mjs --main-key ... --main-cert ... --alt-key ... --alt-cert ... --data <temp dir>` with throwaway EC P-256 PEM files kept outside the repo. The results file's "Build notes" give the provisioning broadcast. |
| Hub: fetcher, extraction, `yt-dlp`, Markdown and Yjs | [hub/RESULTS.md](hub/RESULTS.md) | `cd hub && npm install && node gen-fixtures.mjs && node gen-fixtures2.mjs`, then the `node --test` and `node --experimental-transform-types` commands in each proof section (SSRF: `safe-fetch.matrix.test.ts`; Markdown and Yjs: `md-doc.test.ts`; XSS: `xss.test.mjs`; benchmark: `bench-all.mjs`). The `yt-dlp` tests skip when `hub/bin/yt-dlp.exe` is absent. |
| Mail and Microsoft | [mail/RESULTS.md](mail/RESULTS.md) | `cd mail && npm install --no-audit --no-fund && node src/gen-fixtures.mjs && npm test` (87 tests). The live Cloudflare and Graph checks use `src/cf-deploy.mjs`, `src/ingest-stub.mjs`, `src/smtp-probe.mjs` and `src/graph-live-check.mjs` and are owed. |

## Applying the Android patches

The Android prototype is not in the tree. It is three patches against the commit the spike started from, applied from the repository root **in this order** with `git apply`:

```
git apply docs/delivery/spikes/ss3/android/spike-a.patch
git apply docs/delivery/spikes/ss3/android/spike-a-sqlite-workaround.patch   # optional
git apply docs/delivery/spikes/ss3/android/spike-b.patch
```

- `spike-a.patch`: the share activity and queue, the trampoline, the widget, the tile, the config plugin and strips, the capture link and the placeholder route.
- `spike-a-sqlite-workaround.patch`: an optional local workaround for the pre-existing Android boot crash (`openMobileDatabase().exclusive`, see the plan's Milestone 890 entry). Without it the app aborts about 0.4 s after JS start on API 35 and 36 x86_64 emulators. It is the starting point of the production fix at Milestone 898.
- `spike-b.patch`: the streaming transport (`putFileRange`), the WorkManager uploader and the debug-only provisioning receiver, on top of the first two.

The patches are the starting point for Milestones 902 and 903. They carry debug-only code (`src/debug`) that must not reach a release manifest.
