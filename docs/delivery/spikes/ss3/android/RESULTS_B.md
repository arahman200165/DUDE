# SS3 Android spike, part B (PD-181 / PD-184 / PD-186): results

Status: COMPLETE 2026-12-07 (nothing committed; working tree left in place on top of part A). Emulator `Pixel_8_Pro_API_35` image running API 36 (`sdk_gphone64_x86_64`, google_apis, rooted shell). Hub side: a **protocol-faithful FAKE Hub**, not the real Hub (see "What the fake mirrors"). Part B changes are in `spike-b.patch` (on top of `spike-a.patch` and the local sqlite workaround).

## Verdicts

| Proof | Verdict | One-line evidence |
|---|---|---|
| B1 Streaming 64 MiB through `PinnedHubTransport` | **PASS** | 8 x 8 MiB chunks, `putFileRange` (path + offset + length, never bytes); Hub-computed SHA-256 = source; memory flat (native heap 29.9 -> 29.8 MB, RSS 261 -> 266 MB); wrong certificate and wrong pin fail closed before any HTTP byte; no secret in logcat |
| B1b `native.ts` and `rawBody` | **PASS (by design, recorded)** | `rawBody` stays refused for real byte arrays; a file range is an empty `Uint8Array` marker in a `WeakMap`, so the unchanged portable `uploadFileResumable` works (2 vitest specs); JS bridge marshalling NOT run on device (OWED) |
| B2(i) Native Kotlin `CoroutineWorker` | **PASS** | authenticates with the Keystore key and uploads with the app process dead; resumes after `kill -9` mid-upload with the same session; no duplicate item; lost-receipt replay returns `duplicate:true`; airplane, locked device, Doze, reboot behave |
| B2(ii) Headless JS | **FEASIBLE IN PRINCIPLE, REJECTED** | the JS bundle evaluates in ~0.54 s from a background component with no activity; but it needs an entry change, puts SQLite and the known sqlite crash on the critical path, and gains nothing |
| Decision | **GO with (i), the native Kotlin uploader** | foreground-only fallback not needed; PD-181 Android go/no-go item "a WorkManager job can authenticate and upload one queued capture with the app closed" is met on an emulator against a fake Hub |

## What was built (all under `apps/mobile/`)

- `modules/dude-hub/.../PinnedHubTransport.kt`: `putFileRange(origin, pins, path, token, file, offset, length, sha256, publicCaDomain)` streams one range as a raw `application/octet-stream` PUT through a 64 KiB buffer with an exact `Content-Length`; path is restricted by regex to `/api/v1/(ingest/)?uploads/<id>/chunks/<n>`, the token to `ddt_`, the only extra header is `X-Chunk-SHA256`; same pinned or public-CA trust, no redirects, JSON response capped at 4 MiB; per-operation timeouts 60 s, call limit 10 minutes (the JSON client keeps its 15 s). `sha256Range(file, offset, length)` hashes a range natively. Both cap a range at 32 MiB (`UPLOAD_CHUNK_SIZE_MAX`).
- `modules/dude-hub/.../CaptureUploads.kt`: `CaptureUploads.schedule(context, replace)` (one `OneTimeWorkRequest`, `NetworkType.CONNECTED`, exponential backoff from 30 s, **not expedited**, unique work `savesphere-capture-upload`), `UploaderTarget` (the Hub target file the worker reads, no secret), `HubSession` (hello check, challenge, `DeviceIdentity.signChallenge`, token in memory, one re-authentication on 401), `CaptureUploadWorker` (see "The job").
- `modules/dude-hub/.../DudeHubModule.kt`: JS functions `putFileRange`, `sha256Range`, `setCaptureUploadTarget`, `clearCaptureUploadTarget`, `scheduleCaptureUpload`; `privateFile()` accepts only canonical paths under `filesDir/savesphere-capture` or `cacheDir`.
- `modules/dude-hub/android/build.gradle`: `androidx.work:work-runtime-ktx:2.12.0` moved here from the capture module (the worker needs the `internal` `DeviceIdentity` and `PinnedHubTransport`); `modules/dude-savesphere-capture/android/build.gradle` now has `implementation project(':dude-hub')` and `SaveSphereShareActivity` calls `CaptureUploads.schedule(app)` after the copy. The Gradle project path `:dude-hub` resolved without any settings change.
- `src/hub/native.ts`: bridge types, `fileRangeSource`, `fileRangeSha256`, `setCaptureUploadTarget`, `clearCaptureUploadTarget`, `scheduleCaptureUpload`, and the `rawBody` handling. `src/hub/file-range.spec.ts` (new).
- Debug-only (`modules/dude-hub/android/src/debug`, folded into the release variant only by the local init script, never in a shipped manifest): `SpikeUploaderReceiver` (PROVISION, RUN, KEYINFO, PROBE, HEADLESS) and `HeadlessProbe`.
- `docs/delivery/spikes/ss3/android/fake-hub/fake-hub.mjs` (the fake Hub).

### What the fake mirrors (exact real routes and contracts)

From `packages/contracts/src/hub`: `GET /api/v1/hello` (`hello.schema.ts`, only the fields the worker reads: `hubInstanceId`, `authorityState`); `POST /api/v1/auth/device/challenge` and `POST /api/v1/auth/device/token` (`devices.schema.ts`: 60 s single-use nonce, Ed25519 signature over `dude-device-auth:v1|<hubInstanceId>|<nonce>|<deviceId>` verified against the enrolled public key, `ddt_` + 43 base64url token, TTL configurable, default 15 min); `POST /api/v1/uploads`, `GET /api/v1/uploads/:id`, `PUT /api/v1/uploads/:id/chunks/:index` (raw octet-stream, `Content-Length` required else 411, `x-chunk-sha256` verified, length checked against the session chunk size, idempotent by index), `POST /api/v1/uploads/:id/complete` (assembles in order, verifies size and declared SHA-256) (`uploads.schema.ts`, `apps/hub/src/server/routes/uploads.ts`). **Not in the real Hub yet, taken from the plan text:** `POST /api/v1/savesphere/captures` with the key in the body, `capture_receipts` semantics (first answer replayed: 201 first, 200 `duplicate:true` after), and a **device principal** on the upload routes. Verified by reading `routes/uploads.ts`: today every upload route uses `requireOwner` and a device token gets 403, and `UploadPrincipal` is `{ kind: 'owner' }` only; PD-184's widening is real work for 902.
Not mirrored: `tls/certificates` pin verification (the JS layer does it in the foreground and the worker uses the stored pins), the `savesphere` category check, owner/ingest principals, audit events, disk guard.

## B1. Streaming binary through `PinnedHubTransport`: PASS

- **64 MiB** random file (SHA-256 `9593f16404bf2fca15f980e9a39bfcef2338fc0dcae09023fa101dc420c0e863`), shared through the part A intake, uploaded by the worker in 8 chunks of 8 MiB (the contract default, negotiable 1-32 MiB). The fake Hub's blob SHA-256 after `complete` equals `sha256sum` of the source; the receipt item lists the same hash and size.
- **Memory (`dumpsys meminfo`, sampled every second across the 8 PUTs):**

| Process | Native heap PSS | Java heap PSS | Total PSS | Total RSS |
|---|---|---|---|---|
| UI process, before | 29.9 MB | 16.1 MB | 155 MB | 261 MB |
| UI process, during (all samples) | 29.8-30.0 MB | 15.1-15.8 MB | 160 MB | 266 MB |
| UI process, after | 29.8 MB | 15.2 MB | 160 MB | 266 MB |
| Worker-only process (app killed, no UI, no JS runtime), during chunk PUTs 1 to 4 | 4.1 MB | 13.7 MB | 113.7 MB | 203.2 MB |

  Flat within 0.5 MB, against a 64 MiB file and 8 MiB chunks: nothing is buffered. (An earlier identical run: native heap 29.3 to 29.4 MB.)
- **Throughput:** hashing 64 MiB took 148 ms in total; the PUTs took 29.8 s. The emulator's own TCP path to the host, measured with `nc` and no TLS, moves 64 MiB in 24.9 s (2.6 MiB/s), so the transport runs at about 80% of the link and is not the bottleneck. Real numbers need a real network (OWED).
- **TLS pinning still enforced:** a server with another certificate on `:8444` while the stored pin is the `:8443` certificate: `SSLHandshakeException: tls-pin-mismatch`, the server logged `tlsClientError CERTIFICATE_UNKNOWN`, **0 HTTP requests** reached it. The right server with the wrong pin: the same. (The worker's reaction is below.)
- **No secrets in logs:** logcat of the final full run has 0 occurrences of `ddt_`, `Bearer`, `nonce`, `signature`, the host address, the pin or capture text. Worker log lines carry only: run started/finished, "device session established", an 8-character prefix of the queue key with file index and chunk counts and milliseconds, receipt status and `duplicate`, and a refusal class. The Hub side (fake) never logs the token (`auth=valid|invalid|none`). Not on disk either: the token lives in memory; `upload-state.json` holds only `uploadId`, `done` and `blobRef`.
- **Expired token in the middle of an upload** (token TTL 12 s, 64 MiB): the Hub answered 401 on two chunk PUTs, the status reached the worker (no broken pipe while the 8 MiB body was being written), the worker re-authenticated (3 tokens) and resent: `chunkPuts=10` for 8 chunks, one item, SHA-256 equal.

### B1b. `src/hub/native.ts` and `rawBody`

`HubRequest.rawBody` is a `Uint8Array`; bytes must never cross the bridge (a 32 MiB array through the Expo bridge is the problem the streaming path exists to avoid). Design chosen, no `@dude/api-client` change: `fileRangeSource(path, size)` is an `UploadSource` whose `read(offset, length)` returns an **empty** `Uint8Array` registered in a `WeakMap` with `{ path, offset, length }`; `fileRangeSha256` is the `sha256Hex` option (it calls native `sha256Range`); `androidHubTransport` turns a registered marker into `putFileRange` (only `PUT`, only a `ddt_` bearer, the hash header forwarded). A real byte array, a non-PUT or a missing/odd bearer is still refused with the same generic error. `file-range.spec.ts` (2 tests, passes, with the other 64 `src/hub` tests): `uploadFileResumable` over `createHubClient(androidHubTransport(...))` makes exactly the three expected `putFileRange` calls (`[0, 8 MiB]`, `[8 MiB, 8 MiB]`, `[16 MiB, remainder]`), three native hashes, and no call carries bytes. `apps/mobile` typechecks (`tsc --noEmit`, 0 errors). **Not exercised on device:** the Expo marshalling of the `putFileRange` arguments (the range goes as a `List<Double>` because Expo's `AsyncFunction` stops at 8 arguments) and `privateFile()`; the Kotlin function underneath is the one the worker proved.

## B2. WorkManager upload with the app closed

### The job (design i)

Triggered by the share intake (`CaptureUploads.schedule`, KEEP policy), by the app open (REPLACE), and by WorkManager's own retry. A run: read `noBackupFilesDir/dude-uploader/target.json` (Hub URL, pins, public-CA domain, device id, Hub instance id, `keyRef`; written by JS, see fix-forward); list complete queue directories (`envelope.json` present, no `.partial`, no `failed.json`); authenticate (`GET /hello` and compare `hubInstanceId`/`authorityState`, challenge, sign with `DeviceIdentity`, token); per file: reuse the `uploadId` in `upload-state.json` if the Hub still says `open`, else create a session with the declared size and SHA-256; send only the chunks the Hub does not have, each with `x-chunk-sha256`; `complete`; then `POST /api/v1/savesphere/captures` with the queue key as `idempotencyKey`; **delete the directory only after a 2xx receipt**; refresh the widget by an `ACTION_APPWIDGET_UPDATE` broadcast (coded, not verified on screen). Outcomes: IOException or 5xx/408/429 mean `Result.retry()` (backoff from 30 s); another 4xx for a capture writes `failed.json` and the run moves on; **device-level refusals** (401/403, authority mismatch, challenge/token refused) and a **pin mismatch** stop the run with `Result.success()`, keep the queue and never mark a capture failed (only the app can repair them). The loop re-lists the queue until nothing new is left, so a share that arrives during a run is picked up by it.

### Test sequence and results (all with the Hub process stopped or started by hand)

| # | Scenario | Result |
|---|---|---|
| 1 | Capture queued while the Hub is down | worker ran, `ConnectException`, `Result.retry()`, queue kept (backoff 30 s, constraints `CONNECTIVITY` satisfied) |
| 2 | App killed (`kill -9`, HOME first, no force-stop), Hub brought up | process restarted by the system (`Start proc ... for service SystemJobService`), worker authenticated and uploaded 3 files (SEND_MULTIPLE), item created, queue empty |
| 3 | `kill -9` in the middle of a 64 MiB upload (2 chunks stored, third in flight) | restarted by JobScheduler, attempt 1 reused the **same** session (`uploads=1`), sent chunks 2 to 7 only (6 sent), Hub `chunkPuts=9` (3 before + 6 after), `dup=0`, one item, SHA-256 equal. Resume delay after the kill: 2 s in one run, **36 s** in another (JobScheduler backoff after an abnormal stop; the job ran without any help) |
| 4 | Hub records the capture, then drops the response (lost receipt) | attempt 0 failed with IOException, attempt 1 (after the 30 s backoff) reposted the same key: `200 duplicate:true`, `capturePosts=2 replays=1 items=1`, no chunk re-sent (files were `done` in `upload-state.json`), directory deleted after that receipt |
| 5 | Airplane mode on | share intake queued, job pending: `Unsatisfied constraints: CONNECTIVITY`, 0 requests; airplane off: ran by itself, uploaded |
| 6 | Locked device: PIN set, screen off, keyguard showing | uploaded by the job (the Keystore key works with no user present) |
| 7 | `dumpsys deviceidle force-idle` (deep Doze) | deferred (`DEVICE_NOT_DOZING` and `CONNECTIVITY` unsatisfied, 0 requests in 50 s); ran after `unforce` |
| 8 | Reboot, app never opened | queue intact, the job ran again; `WM-RescheduleReceiver: Received intent BOOT_COMPLETED` was handled in the process (no persisted-job file exists for the uid in `/data/system/job`, so WorkManager's own reschedule is what restores it). **Caveat:** the process on this emulator was started by the Quick Settings tile bind, not by the receiver alone; the widget/tile from part A could not be disabled to isolate it (`pm disable-user` is refused for shell). Treat `RECEIVE_BOOT_COMPLETED` as needed |
| 9 | Device refused (Hub instance/authority mismatch, 409 on hello; same class as 401 on challenge or token) | run stopped, `Result.success()`, queue kept, no `failed.json`, no retry; after the Hub knew the device again and the app-open `schedule(replace)` ran, uploaded |
| 10 | Pin drift (stored pin is not the Hub's) | run stopped with no retry loop, queue kept; after the target was rewritten (as the app does after a trust refresh), uploaded |
| 11 | Share intake while a run is in progress / backoff | KEEP leaves a worker that sits in backoff waiting (up to the 5 h backoff cap): see fix-forward |

Notes on testing WorkManager from adb (cost me time, record them): `cmd jobscheduler run -f -n androidx.work.systemjobscheduler <pkg> <jobId>` starts the job, but WorkManager itself then refuses to execute work before its own scheduled time (`Delaying execution ... because it is being executed before`), so a forced run does not skip a backoff; the job id changes on every enqueue (4, 8, 9, 31...); `-n androidx.work.systemjobscheduler` is needed; a killed process is restarted by the system on its own after 2 to 36 s.

### Battery, Doze and standby (honest)

Standby bucket was ACTIVE for every run, so bucket throttling was **not** exercised: `am set-standby-bucket ... restricted` did not stick (the bucket read back as ACTIVE right after a foreground share). Under Doze the job is deferred until a maintenance window (shown above). WorkManager 2.12 on minSdk 29 uses JobScheduler only; the job is not persisted (see #8), restored by `RescheduleReceiver`. App Standby RESTRICTED (a user who never opens the app, or an OEM "battery saver") limits JobScheduler to roughly one run per day per bucket rules: the widget "N waiting" count and the next-app-open retry are the honest fallback. An OEM that kills or freezes the process can delay a run (the frozen cached process was observed: the job ran 36 s after a restart). Android 14+ foreground-service timeouts do not apply: the job is not expedited and starts no service. No wake lock beyond WorkManager's.

### Keystore key facts (decides whether a locked device can run the job)

From `DeviceIdentity.kt` and `KeyInfo` read on the emulator (`evidence/B-keystore-keyinfo.json`): the Hub identity is an Ed25519 seed (BouncyCastle, never in the Keystore) wrapped with an **AES-256-GCM** Android Keystore key, alias `dude.ed25519.wrap.<base64url(SHA-256(environmentId|installId))>.<uuid>` (the `keyRef` is the part after the prefix). `KeyGenParameterSpec`: `PURPOSE_ENCRYPT|PURPOSE_DECRYPT`, GCM, no padding, 256 bits, randomized encryption required. **Not set:** `setUserAuthenticationRequired` (KeyInfo: `userAuthenticationRequired=false`), `setUnlockedDeviceRequired` (not set in code; the `KeyInfo` getter is not exposed by this SDK, so this is from the source), `setIsStrongBoxBacked` (not StrongBox). Emulator: `insideSecureHardware=false`, `securityLevel=0` (software); a real phone is TEE (or StrongBox only if requested). The wrapped seed file lives in `noBackupFilesDir/dude-identities/` (credential-encrypted storage). Consequence: **a locked device can run the job** (proved, #6), with one limit that was NOT tested: after a reboot and before the first unlock (direct boot), credential-encrypted storage and the WorkManager database are unavailable, so no job runs until the user unlocks once. `signChallenge` is not a foreground-only path: it needs only the app process.

### B2(ii). Headless JS: analysis and a small proof

Proof (`evidence/B-headless-probe.txt`): with the process killed and no activity, a background thread called the React host's `start()`: the Kotlin `ReactContext` object existed after 52 ms, and the **release bundle was evaluated 536 ms later** (`Executing ReactInstanceEventListeners`), 1.6 s after the process start. So a JS runtime can be started from a background component in a dead process. No headless task was registered and RootLayout never ran, so no SQLite was opened. Why it is rejected:
1. It needs `AppRegistry.registerHeadlessTask` in the app entry (today `main` is `expo-router/entry`) plus a `HeadlessJsTaskService` and a Worker-to-service handshake that waits for the task callback; the 10-minute job limit then applies to a path with two moving parts.
2. The device session and enrollment live in SQLite behind `SerialGate` (`openProductionWorkbench()` is called only from `RootLayout`); a headless task must open the same database with no UI, and a later activity then opens it again in the same JS context. `apps/mobile/AGENTS.md` records the expo-sqlite 57.0.3 finalize/close crash family, and part A found a crash at HEAD from `withExclusiveTransactionAsync` outside the gate (RESULTS_A environment finding 1). A background process crash there is invisible to the user.
3. Cost: a Hermes runtime and the whole JS bundle (about 100 MB more RSS than the worker-only process: UI process 266 MB vs 203 MB, native heap 29.8 MB vs 4.1 MB) for work that is a few HTTP calls and a file stream; the Kotlin path needs no JS, no bridge and no serial gate, which is exactly why PD-186 made the queue file-based.
4. The native path already proved every property that matters (resume, idempotency, locked, Doze, reboot).

## Decision

**Use (i): a native Kotlin `CoroutineWorker` inside `dude-hub`, authenticating through the Keystore key.** The foreground-only fallback is not needed, but its pieces stay: the next app open calls `scheduleCaptureUpload(true)`, and the widget shows the waiting count.

## B3. Fix-forward list (concrete plan changes)

**PD-186 text**
1. "The job's authentication": replace the either/or with: *a native Kotlin uploader in `dude-hub` signs the Hub's device challenge with the same `DeviceIdentity` (Ed25519 seed wrapped by an AES-GCM Keystore key that requires no user authentication and no unlocked device), obtains a `ddt_` session in memory, and uploads through the streaming path. The job runs while the device is locked but not before the first unlock after a reboot. Headless JS is rejected (reasons in RESULTS_B).*
2. "Binary transport": say `rawBody` stays refused for byte arrays; the bridge gains `putFileRange`/`sha256Range` and JS passes paths and ranges (the empty-marker design keeps `uploadFileResumable` unchanged). Add the closed validation list: path regex, `ddt_` only, hash header only, range <= 32 MiB, files only under `savesphere-capture` or the cache directory.
3. Add the **target file contract**: the worker cannot read SQLite, so JS writes `dude-uploader/target.json` (`hubUrl`, `pins`, `publicCaDomain`, `deviceId`, `hubInstanceId`, `keyRef`) on enrollment, on every `saveEnrollment` that changes pins or authority, and clears it on disconnect and re-pairing; the pin set must be rewritten after every trust refresh because the worker fails closed on a stale pin and stops.
4. **One uploader.** "An upload is attempted while the capture screen is open" should mean: the screen calls `scheduleCaptureUpload(true)` and observes the queue, because the worker starts within about a second of an intake (observed) and two uploaders (JS and worker) on one directory would race and create duplicate sessions. Keep the JS `uploadFileResumable` path for non-queue uploads (the Hub attach flow) only.
5. Keep `RECEIVE_BOOT_COMPLETED` and `WAKE_LOCK` (restore after reboot); the A3 strip idea for them is withdrawn. `FOREGROUND_SERVICE` stays stripped.
6. Queue semantics to state: the queue key (UUIDv7, assigned at intake) is the idempotency key and survives kills; `upload-state.json` holds per-file `uploadId`/`done`; `failed.json` marks a capture the Hub refused with a 4xx other than 401/403 (the UI must show it and offer retry or discard); device-level refusals never mark a capture failed.

**PD-184 / Hub**
7. `UploadPrincipal` widening is real code: `routes/uploads.ts` uses `requireOwner` on all five routes (device = 403 today) and the type is `{ kind: 'owner' }`; Milestone 897-899 must add a device preHandler with the `savesphere` category, keep "consumable only by the creator" (a 404 for others, mirrored in the fake) and keep the chunk route's raw-stream parser.
8. The capture route: 201 on first, **200 with `duplicate:true` on a replay of the same key**, body `{ itemId, key, channel, outcome, duplicate }`; the worker deletes on any 2xx. Files go as completed upload IDs; names and MIME come from the upload session's `name`/`mime` (the worker passes both at create time), so `files` can stay a list of IDs.
9. A 403 on an upload route (device lacks the `savesphere` category) must be distinguishable from a per-capture 403 refusal; the worker treats every 401/403 as "device refused, keep the queue".

**What 902/903 must build or change in the prototype**
10. Move the worker out of the spike shape: unit-test `UploaderTarget.parse`, the queue-state machine (JVM, no Android) and `HubSession` classification; keep the fake Hub as the integration double (and a real `apps/hub` test once 897-899 land).
11. Catch **signing/key failures** (`DeviceIdentity` throws on a deleted or invalid key): today an unhandled exception ends the run as `Result.failure()`; make it "device refused, keep the queue".
12. **Cancel the in-flight call on stop**: `isStopped` is only checked between chunks; a blocking OkHttp call is not cancelled when WorkManager stops the worker, so wrap the call so cancellation invokes `Call.cancel()` (the loss is at most one chunk, since chunks are idempotent).
13. **Proactive token refresh**: the 401 path works (proved) but refresh before `expiresAt - 60 s` avoids a wasted 8 MiB write; also check `authorityEpoch` on the token as `authenticateMobileDevice` does.
14. **Scheduling policy**: KEEP leaves a worker in backoff waiting for up to 5 h. Intake should use REPLACE unless the work is RUNNING (`getWorkInfosForUniqueWork`), app open uses REPLACE; cap backoff or set a short max with a re-enqueue on connectivity.
15. Reuse one OkHttp client per run (each `PinnedHubTransport.request` builds a TLS client: about 0.5 s per call on a cold emulator process for hello, challenge and token), and strip the unused WorkManager auto-initializer only if cold-start cost matters (RESULTS_A note).
16. The 10-minute WorkManager window against a slow link (2.6 MiB/s here) is about 1.5 GiB per run; larger captures resume on the next run (at chunk granularity). State that a capture is never lost by that, and surface "uploading, N of M chunks" from `upload-state.json`.
17. Public-CA mode through the worker uses the same `request`/`putFileRange` path but was **not exercised** (only pinned). The stale-pin stop must not apply to public-CA failures (they surface as `tls-public-ca-untrusted`).
18. `dude-savesphere-capture` -> `:dude-hub` Gradle dependency works; if 902 prefers the worker in the capture module, `DeviceIdentity` and `PinnedHubTransport` need a public API (they are `internal`).
19. Tests: a privacy-test line asserting the **release** manifest has no `SpikeUploaderReceiver`, no `src/debug` component, and that the only new components are WorkManager's (A3 list unchanged); `mobile-native-privacy` "never logs content" scan must include `CaptureUploads.kt` (its logs use key prefixes, counts, statuses).

## Owed live passes

| Item | Why | Owed as |
|---|---|---|
| Against the **real Hub** (device principal on uploads, the capture route, `savesphere` category, real audit) | neither exists yet; the proof used a fake that mirrors the contracts | OWED-LIVE-PASS after Milestone 897-899 |
| Real phone: TEE/StrongBox key, real network and TLS throughput, OEM battery managers (Samsung, Xiaomi), App Standby RESTRICTED | emulator software keystore, link of 2.6 MiB/s, standby bucket would not set | OWED-LIVE-PASS |
| Direct boot / first unlock after reboot | not tested | OWED-LIVE-PASS |
| JS bridge call of `putFileRange` on device, `privateFile()` rejection cases | unit-proved with a mocked native only | OWED (instrumented or Maestro) |
| Public-CA trust through the worker | only pinned exercised | OWED-LIVE-PASS (the `PublicCaTunnelAcceptanceTest` setup fits) |
| Widget "N waiting" refresh after the worker deletes a directory | broadcast coded, not read on screen | OWED-LIVE-PASS |
| API 29 image (JobScheduler behaviour, `startActivityAndCollapse` pre-34 from part A) | not booted | OWED-LIVE-PASS |
| App-open reconciliation, failed-capture UI, retry/discard | not built | production work (902/903) |

## Build notes (local, not in the repo)

Same as part A plus: the Gradle init script now folds `src/debug` of both `dude-savesphere-capture` and `dude-hub` into the release variant (the `SpikeUploaderReceiver`); the fake Hub runs with `node fake-hub.mjs --main-key/--main-cert/--alt-key/--alt-cert <throwaway EC P-256 PEM files outside the repo> --data <temp dir>` (HTTPS 8443 with the pinned certificate, 8444 with a second certificate for the wrong-pin proof, admin HTTP on 127.0.0.1:8099); the emulator reaches the host at `10.0.2.2`; the device is provisioned with `am broadcast -n <pkg>/expo.modules.dudehub.SpikeUploaderReceiver -a x.PROVISION --es hubUrl https://10.0.2.2:8443 --es pin <spki>` (creates the Keystore identity through the production `DeviceIdentity`, writes the target and `files/spike-provision.json` with the public key), then the public key is POSTed to the fake Hub's admin endpoint. No secret is in the repo: certificates, keystore and tokens are throwaway and outside it. `adb install` needs a Windows path (`C:/...`) under Git Bash; `adb shell run-as <pkg> sh -c '...'` needs the single-quoted form to expand globs on the device.

## Files

New: `modules/dude-hub/android/src/main/java/expo/modules/dudehub/CaptureUploads.kt`, `modules/dude-hub/android/src/debug/**` (receiver, probe, manifest), `src/hub/file-range.spec.ts`, `docs/delivery/spikes/ss3/android/fake-hub/fake-hub.mjs`. Modified: `modules/dude-hub/android/build.gradle`, `.../PinnedHubTransport.kt`, `.../DudeHubModule.kt`, `src/hub/native.ts`, `modules/dude-savesphere-capture/android/build.gradle`, `.../SaveSphereShareActivity.kt`. Evidence: `evidence/B-run-summary.txt`, `evidence/B-keystore-keyinfo.json`, `evidence/B-headless-probe.txt`. Patch: `spike-b.patch` (see its header comment in this file's last section).

## How `spike-b.patch` was checked

`spike-b.patch` is `git diff-tree -p` between two tree objects built with a temporary index: the part A state (A + the local sqlite workaround, captured before the first edit as tree `cc7ee670...`) and the final tree, limited to `apps/mobile` and `docs/delivery/spikes/ss3/android/fake-hub`. Check (run, 0 mismatches): the 40 files touched by the three patches were exported from `HEAD` into a scratch directory, `spike-a.patch`, `spike-a-sqlite-workaround.patch` and `spike-b.patch` were applied in that order with `git apply`, and the blob hash of every resulting file equals the blob in the final tree (the working tree as it was left). Hashes are compared on the LF-normalised blobs because the working tree has CRLF line endings (`core.autocrlf`). `RESULTS_B.md`, the evidence files and the part A documents are not in the patch.
