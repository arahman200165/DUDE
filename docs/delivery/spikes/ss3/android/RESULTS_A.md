# SS3 Android spike, part A (PD-181 / PD-186): results

Status: COMPLETE 2026-12-07 (nothing committed; working tree left in place for part B). Emulators: `Pixel_8_Pro_API_35` (google_apis_playstore, x86_64) and a throwaway `spike_api36` (google_apis, x86_64). Prototype: `apps/mobile/modules/dude-savesphere-capture/` and `apps/mobile/plugins/with-savesphere-capture.cjs`.

## Environment findings (read first)

1. **The app at HEAD crashes ~0.4 s after JS start on both emulators (API 35 and API 36, x86_64), with and without the spike code.** Native abort `Scudo ERROR: invalid chunk state` in `libexpo-sqlite.so` (`sqlite3_finalize` <- `SQLiteModule.closeDatabase` on a `DefaultDispatch` coroutine thread). Reproduced with: spike + WorkManager, spike without WorkManager, non-debuggable release, and a baseline build with the spike module and plugin removed (API 36). Root cause isolated by experiment (not by a native debugger): `openMobileDatabase().exclusive` uses `db.withExclusiveTransactionAsync`, which opens a second native connection and closes it with `closeAsync` OUTSIDE the `SerialGate` (the documented expo-sqlite 57.0.3 finalize bug family, see apps/mobile/AGENTS.md "All SQLite access"). Replacing the body of `exclusive` by `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` on the single gated connection makes the app stay alive (pid stable 15 s+). That workaround is a local-only edit of `apps/mobile/src/storage/expo-sql.ts`, NOT part of `spike-a.patch` (see `spike-a-sqlite-workaround.patch`); it is a production bug to schedule, not a spike result.
2. Release builds need the signing guard satisfied (`with-preview-signing.cjs`); for the spike a throwaway keystore and placeholder `DUDE_ANDROID_*` env vars were used (nothing written into the repo). `run-as` needs a debuggable app, so the runtime proofs use a release build made debuggable by a Gradle init script (not in the repo); the A3 manifest is from the true release variant.
3. Build commands (Git Bash, JDK 17 = Android Studio jbr): `npx expo prebuild --platform android --no-install` then `./gradlew -I <init> :app:assembleRelease -PreactNativeArchitectures=x86_64` (about 1-3 min warm).

## A1. SEND_MULTIPLE (and SEND) durable copy: PASS

Implementation: `SaveSphereShareActivity` (exported, `Theme.Translucent.NoTitleBar` + worker thread, because `Theme.NoDisplay` must finish before `onResume` and cannot wait for a copy; `taskAffinity=""`, `excludeFromRecents`, `configChanges` so a rotation cannot kill the copy; filter `SEND` + `SEND_MULTIPLE`, MIME `*/*` and `text/plain`). `CaptureStore.ingest` writes `filesDir/savesphere-capture/<uuidv7>/`: `.partial` marker first, files copied with a 64 KiB buffer and `MessageDigest` SHA-256 fed from the same loop, `fd.sync()` per file, `envelope.json.tmp` + fsync + `Files.move(ATOMIC_MOVE)`, then the marker is removed. "Complete" = envelope present and no `.partial` (`CaptureStore.completeKeys`). Only `content:` URIs are copied. Display names are sanitized (`safeName`: no separators or control characters, no leading dots, 120 chars, index prefix `000-`). `takePersistableUriPermission` is attempted and recorded as `persistedGrant`: it is `false` for every share URI (as expected; the copy is the durable step). After the copy it starts `dude://savesphere/capture?shared=<key>` and finishes.

How the shares were driven. `adb shell am start -a SEND --eu EXTRA_STREAM content://media/...` with `--grant-read-uri-permission` FAILS (`SecurityException`, recorded as a `failures[]` entry in the envelope): `am` grants only for `data` and ClipData, and does not migrate `EXTRA_STREAM` to ClipData the way `Context.startActivity` does for a real sender. So a debug-only sender was added to the module's `src/debug` source set (`SpikeSenderActivity` + non-exported `SpikeFileProvider` over `filesDir/spike-src`, ClipData + `FLAG_GRANT_READ_URI_PERMISSION`, exactly what a well-behaved app does); it is folded into the release variant only by the local Gradle init script and is not in a shipped manifest.

| Case | Result |
|---|---|
| Text share (`SEND text/plain`, EXTRA_TEXT URL + subject) | envelope has `channel:"share-android"`, `key` (UUIDv7), `createdAt`, `text`, `subject`, `url` (detected), `files:[]`; capture route opened with `shared=<key>` and `waiting=1` |
| Single 20 MiB file (`SEND`) | `files/000-big20mb.bin`, size 20971520, envelope sha256 = `b972ffff...d643` = `sha256sum` of the source and of the stored copy |
| 5 files (`SEND_MULTIPLE`, 150 KB to 750 KB) | 5 files `000-` to `004-`, all five envelope sha256 equal the source `sha256sum` values |
| 300 MiB file (zero-filled) | complete in 1.38 s (about 217 MiB/s including SHA-256 and fsync), no OOM (streaming; never held in memory) |
| Copy survives the main app being force-stopped immediately after (`am force-stop` right after the capture, pid gone) | envelope.json and all 5 files unchanged, `sha256sum` still matches |
| Process killed MID-copy (`force-stop` once `.partial` appears) | directory has `.partial`, a 4.7 MiB truncated file and NO `envelope.json`: never counted complete (`completeCount` excludes it) |

Timing (API 36 emulator, cold process, 20 MiB): `START share` 04:36:01.196 to `START VIEW dude://` 04:36:01.466 = 270 ms.

Findings and production notes:
- A mid-copy process kill leaves an orphan directory; production needs a startup sweep of `.partial` directories older than N minutes, and the sender's original is the only recovery (nothing shows in the UI).
- The share activity must stay alive until the copy ends (the temporary read grants die with it); do not move the copy into WorkManager or a service without taking the grant first.
- The existing `MainActivity` SEND filter (PD-091 tool path) and the new `SaveSphereShareActivity` both match a `text/plain` share: the system chooser shows two targets. PD-186's "sheet with Save to SaveSphere / Open in a tool" needs one of them removed (suggest: only the new activity keeps the filter and forwards "Open in a tool" to the existing JS path).
- Free-space exhaustion is caught per file (`IOException` becomes a `failures[]` entry in the envelope); not exercised on the emulator.

## A2. Widget and Quick Settings tile from a cold start: PASS for the tile and the widget once a design flaw was fixed; third-party launchers and API 29 OWED-LIVE-PASS

App facts: `minSdk 29`, `targetSdk/compileSdk 36`, `scheme dude`, `MainActivity` is `singleTask`. Emulator: API 36 (tile uses the `PendingIntent` overload of `startActivityAndCollapse`, required from API 34; the pre-34 `Intent` overload is coded but NOT exercised: OWED on the API 29 image).

### The capture link, the router and the lock gate (what happens to `dude://savesphere/capture`)
- `app/+native-intent.tsx` sent every link through `mobileDeepLinkPath`, which refuses any query string and any non-`open`/`tools` target and falls back to `/(tabs)`. By code reading (not run on the unmodified tree), a widget or tile link would just have opened Home. The spike adds `src/navigation/capture-link.ts` (strict: `mode` in `note|link|photo`, `shared` = UUIDv7, anything else becomes the bare route) and a placeholder route `app/savesphere/capture.tsx`. This stretches the "deep links stay navigation-only, no query payloads" rule in apps/mobile/AGENTS.md: the capture link carries only a fixed mode word or an opaque queue key, never content. That text needs a dated amendment.
- There is no lock or login gate. Not enrolled ("Standalone"): the link opens the capture route normally (tested: every run in this spike is an unenrolled app). The ONLY gate is `RootLayout` returning a plain "Opening private device storage..." view until `openProductionWorkbench()` resolves; the router tree is not mounted until then. On a storage failure the retry screen shows and the capture route is never reached (from code; not reproduced). The vault has no deep link and is unaffected.
- Hostile or malformed links (`?mode=evil`, `?shared=../../x`, extra params) open the bare `mode=none shared=none` route.

### Tile (`SaveSphereTileService`, permission `BIND_QUICK_SETTINGS_TILE`, filter `QS_TILE`, exported=true as the system requires)
`adb shell cmd statusbar add-tile <component>` works on API 36. `click-tile` only reaches a tile that is "listening", so the panel must be open first: `cmd statusbar expand-settings; cmd statusbar click-tile <component>` (without it: `TileLifecycleManager: Managed to get click on non-listening state`).
- App force-stopped (pid gone): click-tile, then `START dude://savesphere/...`, `Displayed MainActivity +857ms`, route shows `mode=note`: PASS.
- Process killed by the OS but task kept (`am kill`): PASS after the trampoline fix below (FAILED before it, see the next section).

### Widget (`SaveSphereWidgetProvider`, 4x1, `resizeMode horizontal|vertical`, Note / Link / Photo + "N waiting", `updatePeriodMillis=0`)
Placed by driving the Pixel launcher with uiautomator (long-press home, Widgets, search "DUDE", drag the 4 x 1 preview to the workspace; helper `ui.sh` in the scratch area, not in the repo). `dumpsys appwidget` shows the provider valid (`zombie=false`) and the bound widget. The home screen shows `Note | Link | Photo | 2 waiting` (the count equals the number of complete envelope directories; `refreshAll` runs after every ingest).
- **Receiver `android:exported`: `false` is sufficient and is what the plugin sets.** With `exported="false"` and the single `APPWIDGET_UPDATE` intent filter, the provider is listed in the picker, binds, and receives `onEnabled` and `onUpdate` (logcat `SaveSphereWidget: onEnabled / onUpdate ids=2`): the system broadcasts as `system_server`, which bypasses the exported check. (An implicit-intent filter with `exported` unset would not install on target 31+; it must be explicit.) OWED: confirm on a Samsung/OEM launcher.
- **Force-stop kills the widget, by design of Android.** After `am force-stop` (or Settings, Force stop) the launcher shows the "loading" placeholder and nothing is tappable until the app is launched once (PendingIntents and the provider are cancelled). So "cold start" for the widget must mean process death, not force-stop. Tested: (a) `am kill` (what the OS does under memory pressure; PendingIntents survive) and (b) swipe-away from Recents (task removed, process dead). Real users cannot tap a force-stopped widget; document it as a known limitation.
- Widget Note/Link/Photo taps from a dead process: `START dude://savesphere/... pkg=... cmp=.MainActivity`, `Displayed +1s595ms`.

### The real defect found, and the fix (the headline result of A2)
When the OS kills the process but keeps the task in Recents (the normal case for a widget the user taps hours after using the app), `PendingIntent -> MainActivity` restarts the activity with its OLD launch intent and Expo Router replays that old URL; the new link is dropped (never arrives as a JS link event, and it did not reach the module's `OnNewIntent` either; logcat shows no `onNewIntent`). Measured: app last on `mode=photo`; kill; tap widget Note, then Link, then Note: the screen stayed on `mode=photo` all three times (3/3 wrong), and the activity record's intent still held `mode=photo`. Force-stopped or swiped-away tasks were unaffected, and so was a plain `am start` (3/3 right), which is why a naive test passes.
Fix (prototype, 3/3 right afterwards): widget buttons, the tile and the share intake never start `MainActivity` directly. The widget/tile `PendingIntent` targets `SaveSphereLaunchActivity` (not exported, no UI, `noHistory`), which stores the requested link in process memory (`LaunchRequests.pending`) and then starts `MainActivity`; `SaveSphereShareActivity` does the same for `shared=<key>`. JavaScript pulls it with the native `takeLaunchRequest()` from `useCaptureLaunchRequests()` (mounted once in `WorkbenchNavigator`, so only after storage opened, and again on every AppState `active`), and calls `router.navigate`. Results after the fix, all with a stale `mode=photo` task and a dead process:

| Trigger | Expected | Observed |
|---|---|---|
| widget Note | note | `mode=note` |
| widget Link | link | `mode=link` |
| widget Note again | note | `mode=note` |
| tile (OS-killed) | note | `mode=note` |
| share intake (OS-killed) | `shared=<key>` | `shared=01a24ff3-...` and `waiting=2` |
| tile after force-stop | note | `mode=note` |

Production consequences: the capture route must also treat "no `takeLaunchRequest`, no params" as valid; the same hole exists today for the existing tool share (PD-091) and every `dude://` link after an OS kill (the old link is replayed): log it as a separate defect.

## A3. Merged release manifest with `androidx.work:work-runtime-ktx:2.12.0`: PASS (strip list verified)

Version: 2.12.0 is the current stable (Google Maven `work-runtime-ktx` release list ends `2.11.2, 2.12.0-alpha01, -beta01, -rc01, 2.12.0`); it built unchanged against Gradle 9.3.1 and the Expo SDK 57 / AGP toolchain, `compileSdk 36`, `minSdk 29`, with no version-catalog change (`implementation 'androidx.work:work-runtime-ktx:2.12.0'` in `dude-savesphere-capture/android/build.gradle`).
Commands (from `apps/mobile/android`, JDK 17, placeholder `DUDE_ANDROID_*` env vars to satisfy `with-preview-signing.cjs`, which refuses any release task without them): `./gradlew :app:processReleaseMainManifest` then `:app:processReleaseManifestForPackage`. Paths: `app/build/intermediates/merged_manifest/release/processReleaseMainManifest/AndroidManifest.xml` (main + libraries) and `app/build/intermediates/packaged_manifests/release/processReleaseManifestForPackage/AndroidManifest.xml` (final). WARNING: `app/build/intermediates/merged_manifests/release/processReleaseManifest/` is a stale directory that is NOT refreshed by those tasks (it still held the debuggable spike manifest); read the other two. Copies: `evidence/merged-release-AndroidManifest.xml` and `evidence/manifest-merger-release-report.txt`.

What WorkManager 2.12.0 contributes (its own `AndroidManifest.xml`, confirmed in the Gradle transform cache and in the merger report): `uses-permission` `WAKE_LOCK`, `ACCESS_NETWORK_STATE`, `RECEIVE_BOOT_COMPLETED`, `FOREGROUND_SERVICE`; components `InitializationProvider` meta-data `WorkManagerInitializer`, `SystemJobService` (exported, `BIND_JOB_SERVICE`), `SystemForegroundService` (not exported), `ForceStopRunnable$BroadcastReceiver`, `RescheduleReceiver` (BOOT_COMPLETED, `enabled=false` until needed), `DiagnosticsReceiver` (exported, `permission DUMP`).
- **No typed foreground-service permissions.** `SystemForegroundService` in 2.12.0 has NO `android:foregroundServiceType`, and no `FOREGROUND_SERVICE_DATA_SYNC` (or any `FOREGROUND_SERVICE_*`) appears anywhere in the merged manifest. The premise that WorkManager adds `dataSync` is false for this version; only the plain `FOREGROUND_SERVICE` arrives.
- `ACCESS_NETWORK_STATE` was already present (expo-network, media3); WorkManager merges into it.

Full `uses-permission` list, FINAL release manifest after the strip below: `ACCESS_NETWORK_STATE`, `CAMERA`, `INTERNET`, `RECEIVE_BOOT_COMPLETED`, `VIBRATE`, `WAKE_LOCK`, plus `io.github.arahman200165.dude.preview.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION` (androidx.core 1.18.0; own-package, not a system permission; it was already merged before this spike, so the "only CAMERA, INTERNET, VIBRATE, ACCESS_NETWORK_STATE" sentence in apps/mobile/AGENTS.md was already slightly off; an exact-set assertion must list it). Before the strip (first release build): the same plus `FOREGROUND_SERVICE`. No other new permission. `WAKE_LOCK` and `RECEIVE_BOOT_COMPLETED` appear, as expected.

Exported components in the final release manifest (6): `MainActivity` (launcher, `dude`, SEND), `SaveSphereShareActivity` (new; SEND + SEND_MULTIPLE), `SaveSphereTileService` (`BIND_QUICK_SETTINGS_TILE`), WorkManager `SystemJobService` (`BIND_JOB_SERVICE`, system-only caller), `DiagnosticsReceiver` and `ProfileInstallReceiver` (both `permission DUMP`, i.e. shell/system only). NOT exported: `SaveSphereWidgetProvider`, `SaveSphereLaunchActivity`, every provider, `SystemForegroundService` is gone. No debuggable flag and no spike class in the final manifest (grep 0).

### Exact changes the productized plugin and test need (all applied in this working tree except the test file, which lives outside apps/mobile)
1. `apps/mobile/app.config.ts` `android.blockedPermissions`: add `'android.permission.FOREGROUND_SERVICE'`. Existing test `mobile config blocks ...` only checks the original names, so it still passes.
2. `apps/mobile/plugins/with-android-privacy.cjs`:
   - `blockedPermissions`: add `'android.permission.FOREGROUND_SERVICE'` (Expo's `withBlockedPermissions` writes `<uses-permission android:name="android.permission.FOREGROUND_SERVICE" tools:node="remove"/>`; generated manifest line 4; merger report shows `REJECTED from [androidx.work:work-runtime:2.12.0]`).
   - `allowedPermissions`: add `'android.permission.WAKE_LOCK'` and `'android.permission.RECEIVE_BOOT_COMPLETED'` (new set: `ACCESS_NETWORK_STATE, CAMERA, INTERNET, RECEIVE_BOOT_COMPLETED, VIBRATE, WAKE_LOCK`).
3. `apps/mobile/plugins/with-savesphere-capture.cjs` also writes the component strip `<service android:name="androidx.work.impl.foreground.SystemForegroundService" tools:node="remove"/>` (generated manifest line 31; merger report: `REJECTED from [androidx.work:work-runtime:2.12.0]`). Both the permission and the component are removed, so a mistaken `setForeground`/expedited request fails closed (no permission, no service) instead of starting a foreground service.
4. `tests/mobile-native-privacy.test.mjs` (NOT edited here; the one failing assertion today, 8 of 9 pass): in the test "privacy plugin strips every blocked permission ...": add `'FOREGROUND_SERVICE'` to the local `blocked` array, and change the `deepEqual` to `['android.permission.ACCESS_NETWORK_STATE', 'android.permission.CAMERA', 'android.permission.INTERNET', 'android.permission.RECEIVE_BOOT_COMPLETED', 'android.permission.VIBRATE', 'android.permission.WAKE_LOCK']`. New tests to add: `with-savesphere-capture` registers exactly one exported share activity (`SEND`, `SEND_MULTIPLE`, MIME `*/*` and `text/plain`, no `data scheme`), a non-exported widget receiver with only `APPWIDGET_UPDATE`, a tile service with `BIND_QUICK_SETTINGS_TILE` + `QS_TILE`, a non-exported trampoline, and the `tools:node="remove"` service entry; and a script that parses the real merged release manifest (`processReleaseManifestForPackage`) and asserts the exact permission set and exported-component list above. Also mention the new `dude-savesphere-capture` module in the "never logs content" test (it has no `Log` of content; the widget provider logs only widget ids).

Smoke test of the stripped build (debuggable variant, API 36): installed package has no `SystemForegroundService` and no `FOREGROUND_SERVICE` grant; WorkManager initializes (`WM-WrkMgrInitializer`, `WM-Schedulers: Created SystemJobScheduler`) and the share intake, route and tile still work.

Other WorkManager observations for part B / production:
- WorkManager auto-initializes through `androidx.startup` at EVERY process start, including a process started only by the tile bind or a widget tap (logcat at process start: `Initializing WorkManager with default configuration`, `ForceStopRunnable: Performing cleanup operations`, which opens WorkManager's Room database). If that cold-start cost matters, remove the `androidx.work.WorkManagerInitializer` meta-data (`tools:node="remove"` inside `InitializationProvider`) and initialize on demand; not done in the spike.
- With `minSdk 29` WorkManager always uses `JobScheduler`; `RECEIVE_BOOT_COMPLETED`/`RescheduleReceiver` only serve the AlarmManager fallback below API 23 and `WAKE_LOCK` the same path. PD-186 accepts both; part B should decide whether to strip them too (a `tools:node="remove"` on the permission and on `RescheduleReceiver`) once the job is proven to survive a reboot.

## Not proven here (owed)

| Item | Why | Owed as |
|---|---|---|
| Widget on a non-Pixel launcher (exported=false) | only the Pixel launcher on the emulator | OWED-LIVE-PASS |
| Tile on API 29 (pre-34 `Intent` overload of `startActivityAndCollapse`) | API 29 image not booted (time box) | OWED-LIVE-PASS |
| Tile tap with a locked screen (`unlockAndRun`) | headless emulator | OWED-LIVE-PASS |
| Hostile display names in a real share (`../x`, control characters) | `safeName` coded, the MediaStore/provider names used were benign | unit test (JVM) before production |
| Free-space exhaustion during a share | not exercised | JVM/instrumented test |
| Real third-party senders (Photos, Files, Chrome) and the system share sheet with two targets | adb/debug sender only | OWED-LIVE-PASS |
| Widget placeholder preview image, theming, `reconfigure`, dark/light | spike used static hex colors in widget XML | production work |

## Files

New: `apps/mobile/modules/dude-savesphere-capture/**` (Kotlin: `CaptureStore`, `SaveSphereShareActivity`, `SaveSphereLaunchActivity`, `LaunchRequests`, `SaveSphereWidgetProvider`, `SaveSphereTileService`, `DudeSaveSphereCaptureModule`; resources; `src/debug` spike sender and provider), `apps/mobile/plugins/with-savesphere-capture.cjs`, `apps/mobile/src/navigation/capture-link.ts`, `apps/mobile/src/navigation/use-capture-launch.ts`, `apps/mobile/app/savesphere/capture.tsx` (placeholder). Modified: `app.config.ts`, `plugins/with-android-privacy.cjs`, `app/+native-intent.tsx`, `app/_layout.tsx` (one hook call). `spike-a.patch` holds all of them. `spike-a-sqlite-workaround.patch` is the LOCAL-ONLY `expo-sql.ts` workaround for the pre-existing boot crash (environment finding 1); it is currently APPLIED in the working tree so the app stays alive for part B, and it must not be committed as part of the spike (`git checkout -- apps/mobile/src/storage/expo-sql.ts` removes it).

Local-only build tooling (not in the repo): a Gradle init script that sets `buildTypes.release.debuggable = true` and folds the module's `src/debug` into the release source set, a throwaway keystore and placeholder `DUDE_ANDROID_*` variables, and `ui.sh` (uiautomator tap-by-text). Evidence in the repo: `evidence/merged-release-AndroidManifest.xml`, `evidence/manifest-merger-release-report.txt`.
