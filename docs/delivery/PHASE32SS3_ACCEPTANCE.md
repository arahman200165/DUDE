# Phase 32-SS3 implementation and acceptance evidence

**Status: implementation complete (Milestones 889-924, closed 2026-12-12); the owner's real-export runs and the live passes are owed.** SaveSphere Capture and Inbox is built and its automated exit gate is recorded below. Every pass that needs a real phone, a real Cloudflare, Google or Microsoft account, a real mail server, a packaged desktop build, a browser or Electron window against a real Hub, or one of the owner's real exports is **owed**: none has been run, and none is claimed. As with 31E to 32-SS2, SS3 is declared complete with those passes owed and **none of them gates Phase 32-SS4** ([PD-201](PHASE32SS3_PLAN.md#pd-201--closure-an-automated-gate-the-owners-real-export-runs-and-owed-live-passes)).

The decisions are [PD-181 to PD-204](PHASE32SS3_PLAN.md), the as-built record is the [SS3 as-built summary](PHASE32SS3_PLAN.md#ss3-as-built-summary) (what shipped, the planned structure confirmed or corrected, the status of every decision, the constraint audit, the known limitations and the gate record) and the per-milestone detail is in [Deviations and implementation notes](PHASE32SS3_PLAN.md#deviations-and-implementation-notes). The Hub still has one owner and one environment (PD-027).

## Implemented scope

| Milestones | Implementation |
|---|---|
| 889 | Decisions PD-181 to PD-203; program documents amended |
| 890-892 | Spikes (Android capture, Hub link and document path, mail and Microsoft) and the go/no-go record: go for all three tracks; PD-204 added |
| 893-898 | Capture contract, `bookmark` type and inbox backend (`savesphere.db` 0015 to 0018, desktop replica 2, Android migration 3), `CaptureService`, capture and ingest routes, the safe fetcher, the readable-text snapshot, "Archive original" |
| 899-901 | Web inbox, capture page, box, Home panels and bookmarklet; the PWA share target and encrypted capture queue; sign-out flow, capture tokens and extension origins; desktop quick capture and the Agent capture queue |
| 902-904 | Android file queue, share activity, trampoline, capture screen and the Kotlin WorkManager worker, widget and tile; Track A suites |
| 905-908 | Mail pipeline, `POST /api/v1/ingest/mail`, DKIM, the Cloudflare Email Worker and its deploy action, the mail screens, Gmail and Microsoft Graph connectors, the Work device setting |
| 909-911 | IMAP connector; watched-folder capture; Track B suites |
| 912-913 | Import framework; Import and export screens (including the DUDE-format screens 32-SS2 did not build) and the desktop folder import |
| 914-918 | The ten importers: ENEX, browser bookmarks, folders and Markdown, mbox and eml, WhatsApp, Instagram, TikTok, Samsung Notes PDF, OneNote and Teams through Graph; text extraction |
| 919-921 | The Markdown mirror (portable core, grant, outgoing, incoming) and the external-editor round trip |
| 922-923 | Track C suites; the exit suites (vault-leak extension, as-built audit, offline-replay matrix) |
| 924 | The as-built summary, this document, the status pointers and the final gate record |

## Automated exit gate evidence

The gate is [PD-201](PHASE32SS3_PLAN.md#pd-201--closure-an-automated-gate-the-owners-real-export-runs-and-owed-live-passes)'s: every channel captures offline and replays without duplicates; every importer passes its synthetic-fixture suite with preview, idempotent re-run and a report; the mirror round-trips both ways under the Destructive-Action Contract; the SSRF, ingest-token, mail and hostile-archive suites pass; the vault-leak suite stays green; an audit of every 32-SS3 row of the as-built table passes. Counts below are from the milestone entries and are what each suite proved when it was written; the whole-repository gate record is in the [plan's gate record](PHASE32SS3_PLAN.md#gate-record).

### What each suite proves

| Requirement | Suite | Command | What it proves |
|---|---|---|---|
| Offline replay matrix | `apps/hub/src/savesphere/savesphere-offline-replay-matrix.spec.ts` (45 tests, [Milestone 923](PHASE32SS3_PLAN.md#milestone-923---exit-suites-vault-leak-extension-as-built-audit-offline-replay-matrix-pd-200-pd-201-pd-202)) and its registry `offline-replay-matrix.ts` | `npx vitest run --config vitest.hub.config.mts apps/hub/src/savesphere/savesphere-offline-replay-matrix.spec.ts` (also in `npm run test:hub`) | A registry typed over the `CAPTURE_CHANNELS` enum, so a new channel fails to compile; each cited client-side spec exists, is picked up by its runner config and still matches its text; every Hub-reachable channel, the four mail drivers and the ten importers replay through one shared kit with no duplicate item |
| Capture replay per channel | `apps/hub/src/server/savesphere-capture-replay.spec.ts` ([Milestone 904](PHASE32SS3_PLAN.md#milestone-904---track-a-gate-replay-ingest-token-ssrf-and-vault-leak-suites-android-capture-flows)); the web, Agent and Android queue specs it cites (`apps/web/src/app/core/savesphere/savesphere-capture-queue*.spec.ts`, `apps/device-agent/src/savesphere/capture/*.spec.ts`, `apps/mobile/src/savesphere/capture/*.spec.ts`, the Kotlin queue-machine JVM tests) | `npm run test:hub`, `npm test`, `npm run test:mobile`, `npm run test:electron` | Scenarios A to E for every channel: an offline burst replayed with the same key (in order, reversed, parallel; 200 `duplicate:true`, one item), a lost receipt, a crash between upload and capture post, a different key with the same URL or hash (one item, `seen-again`, inbox reason `duplicate`), and a queue held past the 24 h upload expiry (re-upload, same key, one item) |
| Ingest-token suite | `apps/hub/src/server/savesphere-ingest-security.spec.ts` (16 tests) | `npx vitest run --config vitest.hub.config.mts apps/hub/src/server/savesphere-ingest-security.spec.ts` | Scope matrix, revoked, rotated and expired tokens on every upload verb, wrong-principal upload session (404), separate rate buckets with `Retry-After`, channel allowlist, exact extension-origin CORS (no credentials, none on owner routes), cross-site bearer guard, robust 413, and no secret, URL, text or key in any log, outbox or audit row |
| SSRF suite | `apps/hub/src/net/safe-fetch/safe-fetch.matrix.spec.ts` (the spike's 86-case matrix as a fixture) and `apps/hub/src/server/savesphere-ssrf-e2e.spec.ts` (33 tests) | `npx vitest run --config vitest.hub.config.mts` on both files | Every address form, DNS rebinding in both orders, redirects to a private or metadata address refused at the hop, ports, oversize and slow responses; 17 blocked forms through `/ingest/captures` and the metadata, readable-text and archive jobs (the extractor and the spawn never run); no resolved or private address in any owner response, job result, log or audit row |
| Mail suites | `apps/hub/src/server/savesphere-mail-security.spec.ts` (25), `savesphere-mail-redelivery.spec.ts` (27), `savesphere-mail-dkim-routes.spec.ts` (11) | same command with each file | Allowlist, DKIM and SPF failures (including an `l=` signature with an unsigned tail), forged `Authentication-Results`, oversize and malformed MIME and bombs (always a 200 drop, never a 5xx), 56 hostile HTML vectors plus 17 remote-reference cases through the real worker-pool parser with zero remote fetches, attachment serving, token scope isolation, read-only providers; the same message redelivered through ingest, Gmail, Graph and IMAP gives one note after crashes and cursor resets |
| Importer suite | `apps/hub/src/savesphere/import/savesphere-import-suite.spec.ts` (76 tests, [Milestone 922](PHASE32SS3_PLAN.md#milestone-922---track-c-suites-importer-suite-hostile-archive-suite-mirror-round-trip-pd-200-pd-201)) | `npx vitest run --config vitest.hub.config.mts apps/hub/src/savesphere/import/savesphere-import-suite.spec.ts` | All ten registered importers: stage, preview (counts, sample, warnings), commit and report; the "Import: source date" collection and tag; only `import-report` in the inbox; staging invisible to search, sync and export; idempotent re-run; a changed re-run adds versions, not duplicates; cancel; resume after a crash between batches; oversize becomes a file item; a canary leak scan over audit, jobs, outbox, logs and errors with counts-only reports |
| Hostile-archive suite | `apps/hub/src/savesphere/import/savesphere-import-hostile.spec.ts` (103 tests; about 2.5 minutes) | `npx vitest run --config vitest.hub.config.mts apps/hub/src/savesphere/import/savesphere-import-hostile.spec.ts` | Through the production worker pool: zip-slip and unsafe paths, bombs, nested archives, huge declared sizes, many, deep, long, duplicate and case-colliding entries, symlinks, malformed and truncated zips, ENEX and ENML XML bombs, hostile JSON and PDFs, hostile HTML; each ends in a closed refusal or warning, the pool then parses a good archive, RSS stays under the limit, the work directory is empty, nothing lands outside staging |
| Mirror round trip | `tests/savesphere-mirror-roundtrip.spec.ts` (20 tests) | `npx vitest run --config vitest.electron.config.mts tests/savesphere-mirror-roundtrip.spec.ts` (also in `npm run test:electron`; about 30 s) | A real temp directory, the engine, the grant service, the incoming service, the watcher, the Agent journal and real Yjs documents: outgoing and incoming both ways, conflicts that never overwrite and stay at one conflict file over repeated cycles, deletes to the trash and the Recycle Bin (a folder fake), a seeded property test capped at 15 s |
| Watched-folder catch-up | `tests/savesphere-watch-catchup.spec.ts` (12 tests) and `apps/desktop/watch-capture/watch-sender-checks.suite.spec.ts` (6) | `npm run test:electron` | The real engine, service and read-only file system over a real temp directory wired to the real Agent runtime: files created, changed and deleted while DUDE is closed are handled at the next start; sources are untouched; a stopped scan resumes with every file once; a 5,000-file tree stays bounded; every fswatch channel refuses an untrusted sender |
| Vault leak | `apps/hub/src/server/savesphere-capture-vault-leak.spec.ts` (7), `apps/hub/src/savesphere/vault/vault-leak-ss3.suite.spec.ts` (22), `tests/savesphere-ss3-vault-leak.spec.ts` (8), `apps/mobile/src/savesphere/capture/vault-guard.spec.ts` (3), plus the SS2 `vault-leak.suite.spec.ts` | `npm run test:hub`, `npm run test:electron`, `npm run test:mobile` | A live unlocked vault beside every channel (the four mail drivers, all ten importers, a vault-id-laden archive, a full `save@` plus watched-folder plus import run): vault tables byte-identical, no vault id, title, secret or blob ref in any table, log, audit or outbox; a DUDE-format export with no vault part imports into a second Hub with an empty vault; the desktop mirror, the external editor and the Agent never read the vault |
| As-built constraint audit | `apps/hub/src/savesphere/savesphere-ss3-asbuilt-audit.spec.ts` (14 tests) | `npx vitest run --config vitest.hub.config.mts apps/hub/src/savesphere/savesphere-ss3-asbuilt-audit.spec.ts` | Parses the PD-202 table and every 32-SS3 row of the program as-built table, requires every row to be claimed, and asserts nine resolutions in code and configuration (queue database, Android share path, manifest allowlist, watching and Agent file operations, JSON limits, extension origins, `items.type` in three stores, mobile uploads, data scope). Exports an `OWED` list, carried below |
| Confirmation boundaries | The specs registered in `scripts/check-high-consequence-gate.mjs`: the mirror grant (web and desktop), import commit, export and import start, the desktop folder import, import-existing files, the mail Worker setup, mailbox connection removals (Gmail, Microsoft, IMAP), the capture-token revoke, the capture-queue sign-out delete, and the external-editor session | `npm run test:high-consequence` (about 5 minutes) | Previews write and send nothing; single-use, window-bound tokens; step-up where the Hub needs it; a made-up, replayed, expired or changed token is refused with nothing changed; secrets are write-only |
| Mail Worker, DKIM and fetcher units | `workers/email-worker/src/email-worker.spec.ts` (14), `apps/hub/src/savesphere/mail/dkim-verify.spec.ts` (43, a 31-row table checked against the hand-rolled oracle), `dkim-verifier.spec.ts` (19), `apps/hub/src/net/safe-fetch/*.spec.ts` | `npm run test:hub` | The Worker's throw-versus-reject matrix and first-header-only verdict; DKIM verdicts across the process boundary and inside the 256 MB heap; the guard classifier and the pinned fetcher |
| Android | JVM tests in `apps/mobile/modules/dude-hub` and `dude-savesphere-capture` (`./gradlew :dude-hub:testDebugUnitTest :dude-savesphere-capture:testDebugUnitTest` from `apps/mobile/android`), `tests/mobile-native-privacy.test.mjs`, `apps/mobile/src/savesphere/capture/*.spec.ts` | `npm run test:mobile`, `npm run check:mobile`, the Gradle command | The file queue format, intake, hashes and a 40 MiB stream through a 64 KiB buffer; the worker's coordination and run policy; the strict launch-link store; the exact permission and exported-component sets (the privacy test checks the real merged release manifest only when a build exists and fails when `DUDE_REQUIRE_MERGED_RELEASE_MANIFEST=1` is set) |

### Exit gate status

| Requirement | Automated evidence | Owed live pass |
|---|---|---|
| Every channel captures offline and replays without duplicates | The replay matrix, `savesphere-capture-replay.spec.ts`, the mail redelivery suite, the watched-folder catch-up suite and the per-surface queue specs | L1 (Android device), L2 (Cloudflare retry and a real `save@`), L3 (Gmail, Graph, IMAP), L4 (OneDrive and network drives, start at login), L6 (browser and Electron panels) |
| Every importer: preview, idempotent re-run, report | The importer suite (all ten, through `graphRig` for OneNote) | R1 to R10 (the owner's real exports) |
| The mirror round-trips both ways under the Destructive-Action Contract | The mirror round-trip spec, the mirror and editor unit suites, the confirmation-boundary specs | L5 (Obsidian, VS Code, Notepad, Recycle Bin on a real Windows desktop) |
| SSRF, ingest-token, mail and hostile-archive suites | The suites above | L7 (the real parser and bundle), L8 (Linux and Docker) |
| Vault-leak suite stays green | The four leak specs above | None; re-run with every later phase |
| An audit of every 32-SS3 row of the as-built table | The audit spec, 9 of 9 hold | L1 (the merged release manifest), L6 (the sign-out warning and encrypted IndexedDB in a real browser) |

### Recorded verification

The whole-repository gate is run by the orchestrator after the last SS3 commit and recorded in the [plan's gate record](PHASE32SS3_PLAN.md#gate-record). A row in the Results table below stays Pending until a result with its counts replaces it.

## Guided owner script

For the owner. Run the groups in any order except where one names another. Each step is an action to take followed by what you should see, written as a checkbox. Tick it when it passes, and record the evidence in the **Result** line under each group and mark Pass or Fail. A Fail is a defect to fix and rerun, not a note; a skipped group stays **Pending** and carries forward.

**Blocking and may-slip.** *Blocking* means the pass is the evidence needed before the owner relies on that capability for real notes or before the 32-SS5 first-release gate. *May-slip* means it can carry to a named maintenance follow-up. Neither kind gates starting 32-SS4. The ten real-export runs (R1 to R10) are part of acceptance by the owner's decision of 2026-12-07 and are blocking for the importer they name.

**Privacy of the results.** Whenever you record a result, record **counts and words only**: item counts, skipped counts, warning codes with their counts, not-fetched counts, versions and dates. Never paste a title, a message, a name, a link, an address, a path from your data or a screenshot of content. Hand-written notes about your own data stay on your machine.

**Common setup.**

- A Hub built from the current `master` as a Windows 11 service (`dude-hub provision status` shows the content store, FTS and blob store `ready`), the owner created, SaveSphere provisioned. A throwaway library is better than real data until the live passes in L1 to L4 pass.
- The desktop app enrolled to that Hub, a browser (Chrome for the base pass), an Android phone paired to it, and the repository checked out on the machine that runs the commands.
- Settings > Sync > SaveSphere on for the desktop and the phone, so captures and imports replicate.
- The owner password for step-up prompts.
- For R1 to R10: nothing else; each group says how to obtain its export.

### L1. Android on a real phone (blocking for the Android capture channel; items marked may-slip can carry)

Sources: Milestones 890, 898, 902, 903, 904 and 923 (`OWED`).

Build a release or a preview build (`npm run mobile:prebuild`, then the Gradle build the `mobile-package` job runs) and install it on a physical phone paired to the Hub. Use a Pixel for the base pass and a Samsung or Xiaomi phone for the OEM step.

- [ ] **Boot fix.** Launch the app and leave it open 60 seconds on the Home tab and the SaveSphere tab. Expect no crash (the `expo-sqlite` exclusive-transaction fix of Milestone 898 was proven only against a Node stand-in). Pass: the app is alive after 60 seconds and `adb logcat -d | grep -i scudo` is empty.
- [ ] **Merged release manifest.** Run `DUDE_REQUIRE_MERGED_RELEASE_MANIFEST=1 node --test tests/mobile-native-privacy.test.mjs` after a fresh release build. Expect it to pass with the exact permission set (`ACCESS_NETWORK_STATE`, `CAMERA`, `INTERNET`, `RECEIVE_BOOT_COMPLETED`, `VIBRATE`, `WAKE_LOCK`, the own-package dynamic-receiver permission) and the six exported components.
- [ ] **Share sheet.** From Chrome share a page link, from Photos share three photos, from Files share a 200 MB file, and from Gmail share one attachment, each to **Save to SaveSphere**. Expect a toast, the sender to return, and each as an item in the inbox within a minute. Expand the DUDE entry in the share sheet and confirm "Save to SaveSphere" and the tool target both appear. Pass: items arrive with the right SHA-256 (compare a file's hash on the phone and in the item's attachment detail) and no share is lost when two are sent within a second.
- [ ] **Widget.** Place the widget on a non-Pixel launcher as well. Tap Note, Link and Photo. Expect the capture screen in each mode. Create two captures with the Hub unreachable (airplane mode) and confirm the widget count rises to 2 within a few seconds of leaving the app, then falls to 0 after reconnecting. Pass: count correct, no crash.
- [ ] **Quick Settings tile.** Add the tile and tap it from a locked screen and from an unlocked one, and, on an API 29 device or emulator, once. Expect the capture screen after unlock. Pass: it opens (may-slip for API 29).
- [ ] **Cold start after an OS kill.** Open the app, swipe it away, run `adb shell am kill <your application ID>`, then tap the widget Link button. Expect the capture screen in link mode, not the old route (the trampoline and `takeLaunchRequest()` are not device-verified).
- [ ] **WorkManager upload with the app closed.** Create a capture of a 50 MB file, close the app, enable and then disable airplane mode, and watch the Hub inbox without opening the app. Expect the item within minutes and the queue directory emptied. Repeat while forcing the app to be killed mid-upload (`adb shell am kill`), and once after a reboot before first unlock (expect a wait until first unlock). Pass: exactly one item each time, no duplicate.
- [ ] **OEM battery manager and Doze (may-slip).** On the Samsung or Xiaomi phone leave a capture waiting overnight with the app optimised. Record whether it uploaded and how long it took.
- [ ] **Public-CA mode through the worker.** Pair the phone to a Hub reached through the Cloudflare Tunnel (public-CA trust) and repeat the upload test. Expect success and no pin-mismatch stop.
- [ ] **Capture screen.** Take a photo with the camera, pick two photos with the Photo Picker and one file with the document picker. Expect all attach and send; the document picker's `content:` copy is unverified on a device. Also confirm the Retry and Discard of a failed capture.
- [ ] **Maestro flows.** `maestro test apps/mobile/.maestro/live/04-capture.yaml` and `04-capture-share.yaml` (use `maestro.bat` on Windows). Expect both to pass.

**Pass criterion:** every box ticked or an explicit may-slip note. Record: device models, Android versions, build, Hub version, any step that failed.

**Result: Pending.**

### L2. Cloudflare Email Worker deploy, the 10-minute retry test and a real `save@` with DKIM (blocking for the `save@` channel)

Sources: Milestones 892, 905, 906, 907, 911.

Prerequisites: a domain on Cloudflare with Email Routing enabled once in the dashboard (the deploy never enables it), your Cloudflare account ID, and a **short-lived API token** scoped to one account and one zone with Account `Workers Scripts Write` and Zone `Email Routing Rules Write`, `Zone Read` and `Zone Settings Read` (plus a rules-read permission if token creation offers one; record the exact names that worked). The Hub must be reachable from the internet (the Cloudflare Tunnel).

- [ ] **Deploy.** In Settings > SaveSphere > Mail enter the domain and the Hub address, paste the token, press **Review setup** (nothing is sent), read the preview, then **Set up save@**. Expect the five steps (zone, email routing, worker, secret, rule) as Done or Created, the token field cleared, and a one-time minted `ingest:mail` token you never see. Pass: all five done; `save@<domain>` appears in Cloudflare Email Routing pointing at the Worker.
- [ ] **Re-run.** Press the setup again with a new token. Expect Updated steps, a "revoked and replaced" line, no second rule, and the previous Worker token revoked in Settings > Capture tokens.
- [ ] **Secret survival.** Confirm the Worker still holds `INGEST_TOKEN` after the re-upload (`keep_bindings`), the secret can be set on a first version, and the Free plan's CPU limit holds for a large message: send a 20 MiB message and expect acceptance. Record the Cloudflare plan.
- [ ] **Allowlist.** Add your own address to the sender allowlist in Settings > SaveSphere > Mail. Without it, expect a message to be dropped as `sender-not-allowed` and counted.
- [ ] **Real messages.** Send 5 to 10 real mails to `save@`: from Gmail with and without attachments, from Outlook.com, one forwarded through another provider, one with an inline image, a thread of three replies. Expect one note per thread, a section per message, the raw `.eml` attached, attachments attached, and the counters on the Mail screen to match (accepted, repeats, dropped by reason).
- [ ] **DKIM with real DNS.** For a Gmail message confirm the mail counter shows it as authenticated (accepted) and, with the Worker disabled in a test (or a message from a provider Cloudflare reports `dmarc=none` for), that the Hub's own DKIM check authenticated it. Try a message whose signature a forwarder breaks. Record the verdict words only.
- [ ] **The 10-minute retry test.** Run the spike's `docs/delivery/spikes/ss3/mail/ingest-stub.mjs` behind a tunnel as the Hub address (or stop the Hub for 10 minutes) and send a mail from an SMTP client that shows the reply (`smtp-probe.mjs`, or Gmail with its delivery-delay notice). Baseline mail: accepted (250). Stop the Hub or make it answer 503: the probe must see a **temporary 4xx**. Restore: the next attempt must be accepted and appear once. A permanent 5xx during the outage means the documentation is wrong for the account; set `ON_FAILURE=forward` with a fallback mailbox and rerun. Outbound port 25 is often blocked on a home network; use a VPS or Gmail.
- [ ] **Tampering.** Send a message that forges an `Authentication-Results` header and one from an unlisted address. Expect both dropped and counted, nothing stored.

**Pass criterion:** deploy and re-run succeed, the retry test shows a temporary 4xx then one accepted item, real mail authenticates and threads. Record: Cloudflare plan, permission names that worked, retry observation, DKIM verdict words, counter values.

**Result: Pending.**

### L3. Gmail, Microsoft Graph and IMAP against real accounts (blocking for each connector you intend to use)

Sources: Milestones 907, 908, 909, 911, 918.

- [ ] **Gmail.** In your Google Cloud client add `<Hub origin>/api/v1/savesphere/mail/google/callback` to the authorised redirect URIs and enable the Gmail API. In Settings > SaveSphere > Gmail press Link, finish consent in the new tab (`gmail.readonly`, one consent per account), and confirm the Testing-status and unverified-app warnings appear. Apply the `SaveSphere` label to a thread of three messages (one with an attachment) in Gmail, press **Poll now**, and expect one note with three sections. Reply to the thread and apply nothing: expect the reply to be added within five minutes. Remove a message's label: expect nothing removed. Repeat with a Workspace account. Pass: threads captured, no change in the mailbox.
- [ ] **Gmail expiry.** Leave a Testing-status client linked for 8 days and record whether the connection turns to `reauthorize-needed`.
- [ ] **Microsoft, personal.** Register an Azure app ("Accounts in any organizational directory and personal Microsoft accounts"; platform "Mobile and desktop applications"; redirect URI `<Hub origin>/api/v1/savesphere/mail/microsoft/callback`; delegated `User.Read`, `offline_access`, `Notes.Read`, `Mail.Read`; **`Chat.Read` only for the work test**). Link a personal account with authority `consumers` or `common`, pick a folder or a category, and poll. Expect mail from that folder captured and Teams reported as not supported for a personal account.
- [ ] **Microsoft, work or school.** Link a work account with the employer-policy acknowledgement and Teams on. Record the sign-in screens, whether the tenant shows "Need admin approval" or an "unverified" warning, and the refusal sentence if it is blocked (the connector should say your organisation blocked the app and offer forward or copy). If linked: send yourself a Teams message, poll, and expect the self-chat captured (record whether `48:notes` resolved or the member-list fallback was used). Record the refresh-token behaviour across two days.
- [ ] **Microsoft category and delta.** Apply a category to an old message and to a new one and expect both captured with the category watch; record whether `$filter` plus `$orderby` on `lastModifiedDateTime` worked or Graph rejected the combination.
- [ ] **IMAP.** Link a Gmail account with an app password (IMAP on, 2-step verification), the folder `INBOX` first, then a labelled folder. Then link Outlook.com (expect either success or `auth-failed` because basic auth is being retired), Fastmail and a Dovecot server if you have one, a real STARTTLS server on port 143, and a LAN server with `allowSelfSigned` (the warning must show). Expect captured mail, no flags changed on the server (nothing becomes read), and a UIDVALIDITY change handled without duplicates.
- [ ] **Hub down.** Stop the Hub for a day, send mail, restart: expect everything captured on the next polls.

**Pass criterion:** each connector you use captures the right mail once and changes nothing in the mailbox. Record per connector: account kind, outcome words, error codes seen.

**Result: Pending.**

### L4. Windows watched folders and start at login in a packaged build (blocking for watched-folder capture)

Sources: Milestones 910, 911 and 923 (`OWED`).

Use the packaged desktop build (not `npm run electron:dev`), because `supported` for start at login is false in development.

- [ ] **OneDrive folder.** Add a folder inside a OneDrive Files On-Demand folder in Watched Folders and turn on **Capture to SaveSphere** (read the employer reminder if this is a Work device). Expect the existing files listed as existing, not captured. Add one new file, edit one file and expect a new item and a new version. Record whether cloud-only placeholders are hydrated when read and whether sync temp names are ignored.
- [ ] **Network drive and SMB share.** Repeat on a mapped drive and a `\\server\share` folder; unplug the network for a minute. Expect an error state, not "everything gone", and a clean catch-up after reconnecting.
- [ ] **A large real tree.** Turn capture on for a folder with tens of thousands of files, preview the existing files, import them, and watch the Agent stay responsive. Record the counts and the time.
- [ ] **Locks.** Open a file in Word or Excel while it changes and confirm it is retried and captured after it closes.
- [ ] **A link out of the root.** Create a real directory junction or symlink out of a watched folder; expect it skipped as `link` with nothing outside read.
- [ ] **Start at login.** On adding the first capture folder accept **Turn on** in the login offer. Sign out of Windows, change, create and delete files in the watched folder while DUDE is closed, sign in and wait. Expect DUDE to start, the catch-up to capture the changes and the deleted file to be recorded as no longer in the folder, kept in SaveSphere. Also confirm **Not now** is remembered.
- [ ] **Sources untouched.** Compare the watched folder's files (hashes and modified times) before and after the whole pass. Pass: unchanged.

**Pass criterion:** every box ticked. Record: Windows build, folder types, tree size, timings.

**Result: Pending.**

### L5. The mirror and the external editor with real editors (blocking for the mirror and the external editor)

Sources: Milestones 919 to 922. Do this on a Windows desktop in the packaged build.

- [ ] **Grant.** In the SaveSphere mirror card choose a new empty folder, pick two notebooks, press **Preview**, then confirm. Expect one `.md` per item named `Title [id].md` under notebook folders, `_attachments/` for files, front matter with `savesphere_id`, no vault items, and a journal.
- [ ] **VS Code.** Open the folder in VS Code, edit one paragraph of a note and save. Expect a minimal forward edit within seconds in the open note (it does not live-refresh: reopen it), block ids kept. Edit the same block in SaveSphere and in VS Code at once: expect a `(conflict <device> <time>).md` file, no overwrite and exactly one conflict file over several minutes.
- [ ] **Obsidian.** Open the folder as a vault, edit a note, add a wikilink, add a new `.md` file and rename one. Expect the edit applied, the new file becoming a new item, and the rename kept only when it is a recognised rename (a user rename may be undone by the next push: record it).
- [ ] **Deletes.** Delete a file on disk: expect its item in the SaveSphere trash. Trash an item in SaveSphere: expect its file in the **Recycle Bin**. Restore from either side. Confirm nothing is hard-deleted.
- [ ] **Hostile front matter.** Edit a file's front matter to name another notebook, an unknown notebook and a different `savesphere_id`. Expect only valid metadata changes applied and refusals shown as needs-attention.
- [ ] **Windows names.** Create items with titles `CON`, `a:b`, a 200-character title and a case-only rename; test a 260-character path. Record how each is handled.
- [ ] **OneDrive or SMB mirror.** Mirror into a OneDrive folder and into a network share. Record watcher reliability and the 15-minute reconcile.
- [ ] **Revoke.** Revoke the grant. Expect the files left in place and no more writes.
- [ ] **External editor, three editors.** On a note choose **Open in external editor** with VS Code, then Notepad, then Obsidian (or the default `.md` app). Save from each (Notepad and others replace the file by rename; some write backup files). Expect each save to arrive as a new version, **Stop editing** to end the session and the temp copy to be removed, and a 24-hour idle expiry to remove it too (you may test with a clock change). Also open with no `.md` association and record the result.
- [ ] **Antivirus and OneDrive on the temp folder.** Confirm the session folder under `%TEMP%\DUDE\savesphere-editor-sessions` is not synced and that your antivirus does not lock the copy.

**Pass criterion:** every box ticked. Record: editor versions, OneDrive or SMB, which behaviours matched the as-built notes.

**Result: Pending.**

### L6. Browser and Electron passes of every new panel (blocking for the panels you rely on; theme and screen-reader items may-slip)

Sources: Milestones 899, 900, 901, 907, 908, 909, 910, 913, 919 to 921, and the `OWED` sign-out item.

Run in a real browser against the Hub web and in the packaged desktop.

- [ ] **Inbox, capture page and box.** Open `/savesphere/inbox` and `/savesphere/capture` by hard navigation (type the URL), file, tag, snooze, Done and bulk triage; use the bookmarklet from the capture page on three sites; use the capture box and a drop zone; check `Ctrl+K` "Capture to SaveSphere...". Expect no layout break, working keyboard order and no capture content in the console, storage or address bar.
- [ ] **PWA share target and queue.** Install the Hub web as a PWA, share to it from the OS, capture offline, reconnect and confirm one item. Confirm the sign-out warning with unsent captures: **Export as a file**, **Cancel** and **Sign out and delete**; sign in as a different owner (use a second throwaway Hub) and confirm the held-queue prompt. Inspect IndexedDB `dude:v1:savesphere-capture`: entries are encrypted and Clear all data wipes it.
- [ ] **Capture tokens and extension origins.** Create a token, copy it once, use the shown `curl` and PowerShell examples against `/api/v1/ingest/captures`, then revoke it. Add and replace extension origins and confirm exact-origin CORS only.
- [ ] **Mail screens.** Settings > SaveSphere > Mail (status, allowlist, setup) and the Gmail, Microsoft and IMAP panels: layout, the new-tab consent flow, the step-up dialog, password-manager behaviour with `autocomplete=off`, and the frozen `read-only` fields in the setup preview.
- [ ] **Import and export.** Settings > SaveSphere > Import and export: upload a large archive (hundreds of MB), watch progress, commit with step-up, cancel one run, and build a DUDE-format export then verify-import it into a second Hub (including with a vault part and passphrase).
- [ ] **Desktop quick capture.** Press `Ctrl+Alt+N` on a real desktop, type, paste a URL and drag a file from Explorer into the window, then Enter. Expect the local acknowledgement, the item in the inbox and a sensible position, size and theme. Change the hotkey and confirm the tray entry and palette command.
- [ ] **Watched Folders card, mirror card, external-editor button.** Look at each in every theme, contrast mode and forced colors; check keyboard order, focus after step changes and that the live regions are announced.
- [ ] **Production build.** `npm run build` and `npm run build:hub-web`, serve each, hard-navigate `/DUDE/tools/<id>` on the Pages build and `/savesphere`, `/savesphere/inbox` and `/savesphere/capture` on the Hub web build, and run the postbuild `check-cache-budget.mjs`. Record the initial bundle sizes against the 1.4 MB warning and 1.5 MB error budgets.
- [ ] **Screen reader (may-slip).** With NVDA or Narrator, work the inbox, the capture box, the mail setup preview and the import review.

**Pass criterion:** every box ticked or an explicit may-slip note. Record: browser and Electron versions, themes tried, bundle sizes.

**Result: Pending.**

### L7. The compiled Hub with the new dependencies, and a 25 MiB message through the real parser (blocking)

Sources: Milestones 897, 905, 906, 909, 917, 923 (`OWED`).

- [ ] **`hub:compile`.** Run `npm run hub:compile` and start the SEA binary (`dist/hub/...`). Expect it to start with `postal-mime`, `mailauth`, `imapflow`, `linkedom`, `@mozilla/readability`, `saxes`, `pdfjs-dist` and `fflate` bundled. Run `dude-hub provision status` and a smoke of each worker: a readable-text fetch of a public page, a PDF text extraction, an ENEX import and a `save@` mail through the parser. Expect no "module not found" and no worker crash. Record the binary size.
- [ ] **25 MiB message.** Post a 25 MiB `message/rfc822` (a message with a 24 MiB attachment) to `POST /api/v1/ingest/mail` with an `ingest:mail` token and a `dmarc=pass` verdict, with the service running, and a second at 25 MiB plus one byte. Expect the first accepted (peak RSS under about 700 MB while parsing and verifying) and the second a 413. Run two in parallel and record peak memory.
- [ ] **Backup and restore.** Take a Hub backup and restore it onto a second machine. Expect the new tables kept (mail threads, connections, import sources, capture versions) and the connector secrets showing "re-enter" (they are never backed up).

**Pass criterion:** the compiled Hub runs every new worker, the 25 MiB boundary holds and memory stays inside the budget. Record: binary size, peak memory, any missing-module error.

**Result: Pending.**

### L8. Linux and Docker runs of the fetcher, the worker model and the `yt-dlp` kill (may-slip; blocking only if the Hub is run on Linux)

Sources: Milestones 891, 896, 897.

- [ ] **Docker Hub.** Run the Hub in its Docker image (`npm run check:dockerfiles` passes first). Capture a link and confirm metadata and the readable-text snapshot work in the container.
- [ ] **`yt-dlp` kill.** On Linux install `yt-dlp` and a JS runtime, set their paths in Settings > SaveSphere (step-up), archive a short public video, then start a long one and stop it by the 30-minute limit set to one minute: expect the whole process tree killed (no stray `yt-dlp` or `ffmpeg` in `ps`). Run the real-grandchild spec in `apps/hub/src/savesphere/archive/archive-runner.spec.ts` (it runs only off Windows).
- [ ] **Edge cases.** A playlist URL, a login-walled platform, a disk-full staging directory and a cleaned staging directory after a failure. Record the item states shown ("needs yt-dlp", "needs a JavaScript runtime", "not available without signing in").

**Pass criterion:** the kill and the sandbox behave as on Windows. Record: distribution, versions.

**Result: Pending.**

## Guided real-export runs

By the owner's decision of 2026-12-07 the owner can produce every real export, so each importer's **real-data run** is part of acceptance. Each run uses the same screen: **Settings > SaveSphere > Import and export > Import from another app**. The screen shows the ten sources; pick the one named, choose the file (or the Microsoft connection), press stage, wait for **Ready to review**, read the preview, press **Import** (step-up), and read the report. Imported items land in a collection named `Import: <source> <date>` with a source tag and skip the inbox; one inbox entry (reason `import-report`) links to the report. **Re-run** the same file once to confirm idempotence: expect every item unchanged and no duplicates. Preview and report words come from the screen's fixed vocabulary; the warning codes are listed in [`savesphere-imports.schema.ts`](../../packages/contracts/src/hub/savesphere-imports.schema.ts) (the importers add codes such as `duplicate-url`, `content-refused`, `encrypted-content`, `attachment-missing`, `message-unparseable`, `message-too-large`, `message-limit`, `thread-split`, `date-format-guessed`, `group-thread-skipped`, `list-skipped`, `short-link-pending`, `short-link-unresolved`, `pages-without-text` and `pdf-text-unreadable`).

**What to record, for every run, and only this:**

- the number of items in the preview and the number committed;
- the number skipped (items the report lists as skipped);
- the warnings **by code and count** (for example `attachment-missing: 3`);
- for the Microsoft runs, the **not-fetched** count and the paused reason word if any;
- the re-run result as counts (new, unchanged, new versions);
- the run's wall-clock time and the archive size in MiB.

**What to look at (and not write down):** open three imported items and compare them with the source for fidelity; confirm the collection and tag; confirm attachments open; confirm nothing was written to the inbox except the report; confirm the preview showed counts and sample titles only and the report shows counts only, with no title, name, address or message text.

**Pass criterion for every run:** the preview counts match what you know you exported (within the warnings the report explains), the commit completes, the re-run changes nothing, no content appears in the report, and a hostile or unexpected file produced a closed warning, not a crash. Record each run in its table below.

### R1. Samsung Notes (PDF)

- **Obtain.** In Samsung Notes open a note, **Share > Save as file > PDF** (or select several notes, then **Save as PDF**); copy the PDFs to the computer. Include one note that is handwritten only (no text layer) and one typed note. A zip of several PDFs is accepted.
- **Run.** Source **Samsung Notes**; select the `.pdf` or `.zip`.
- **Check.** Preview: one file item per PDF with page counts; handwritten PDFs show pages without text and the warning `pages-without-text` (they are badged "Awaiting text recognition", which 32-SS4 will fill in). After commit the extract job runs in the background: search for a typed word and expect the typed note to be found; the handwritten one is not searchable yet. The original PDF is kept byte for byte.

| Run date | Files | Items in preview | Committed | Skipped | Warnings by code | Pages without text (total) | Re-run (new / unchanged / versions) | Minutes | Result |
|---|---|---|---|---|---|---|---|---|---|
| | | | | | | | | | |

### R2. Evernote (ENEX)

- **Obtain.** In Evernote desktop select notes or a notebook, **File > Export Notes** (or right-click a notebook), choose `.enex`; keep tags and attachments. Include a notebook with images and PDFs, one with a to-do list and one with an encrypted text block if you have it.
- **Run.** Source **Evernote**; select the `.enex` or a `.zip` of several.
- **Check.** One note per Evernote note, the notebook (file name) as a collection under the run's, tags kept, images as `[image: name]` links to attachments, to-do items as tasks, encrypted blocks as a placeholder with `encrypted-content`.

| Run date | Files | Items in preview | Committed | Skipped | Warnings by code | Attachments over limit | Re-run (new / unchanged / versions) | Minutes | Result |
|---|---|---|---|---|---|---|---|---|---|
| | | | | | | | | | |

### R3. OneNote through Microsoft Graph (personal and work or school)

Do this twice, once per account kind. Not an upload: the importer reads through a linked Microsoft connection and needs the delegated `Notes.Read` permission on your Azure app registration (L3 sets it up). Linking a work account needs the employer-policy acknowledgement.

- **Obtain.** No file. Link the account in Settings > SaveSphere > Microsoft (L3). Use a notebook with at least a few dozen pages, some with images or files and one with ink if you have it.
- **Run.** Source **OneNote**; choose the connection; stage the listing and read the estimate (the throttle is 120 requests per minute and 400 per hour; about 7.5 hours for 1,000 pages with two resources each); start the fetch and let it run. It is resumable: close the page, restart the Hub once and confirm it continues; use **Use what was fetched** to finish early.
- **Check.** Notebooks stay notebooks, sections become collections, page text becomes rich text, resources become attachments with `[image: name]` links, ink (default off) is a source attachment only if you enabled it. The **not-fetched** count in the report lists pages that were not retrieved. A 429 pause shows a "Paused" word and resumes.

| Account | Run date | Pages listed | Fetched | Not fetched | Committed | Skipped | Warnings by code | Paused (count / longest minutes) | Ink on? | Re-run (new / unchanged / versions) | Hours | Result |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Personal | | | | | | | | | | | | |
| Work or school | | | | | | | | | | | | |

### R4. WhatsApp

- **Obtain.** In a chat open **More > Export chat** (Android) or **Export Chat** (iOS), choose **Include media** for one chat and **Without media** for another; save the `.txt` or `.zip`. Use chats from at least two phone locales if you have them.
- **Run.** Source **WhatsApp**; select the file(s).
- **Check.** One note per chat with day sections, links as bookmarks (deduplicated), media as attachments with `[image: name]` links, the encryption notice dropped. If the chat's day and month order was ambiguous the report shows `date-format-guessed`: confirm the dates are right. A chat over 2 MiB of text becomes a file item with `item-too-large`.

| Run date | Chats | Items in preview | Committed | Skipped | Warnings by code | Bookmarks created | Re-run with a longer export (new / unchanged / versions) | Minutes | Result |
|---|---|---|---|---|---|---|---|---|---|
| | | | | | | | | | |

### R5. Microsoft Teams (work or school self-chat through Graph; personal data export)

Two runs. The Graph path works for work or school accounts only (the personal-account Teams chat API is unsupported). The personal path reads the personal data-export file.

- **Obtain (work).** Link the work account with Teams on (L3), send yourself a few Teams messages. No file.
- **Obtain (personal).** Request your data at `account.microsoft.com/privacy` (export Teams data), download the archive when ready (it can take days).
- **Run.** Source **Microsoft Teams**; for the work run choose the connection, stage the listing, then start the fetch; for the personal run select the downloaded `.zip` or `.json`.
- **Check.** The self-chat history becomes a conversation note per chat with day sections; the sender is not captured and attachments are links only; a personal account refused for the Graph path says so in plain words (`teams-not-supported`); a work account linked without Teams says to link again with Teams on (`teams-consent-needed`).

| Path | Run date | Chats | Items in preview | Committed | Skipped | Not fetched | Warnings by code | Re-run (new / unchanged / versions) | Minutes | Result |
|---|---|---|---|---|---|---|---|---|---|---|
| Work, Graph self-chat | | | | | | | | | | |
| Personal export file | | | | | | | | | | |

### R6. Instagram

- **Obtain.** Instagram or Accounts Center > **Your information and permissions > Download your information**, choose **JSON** (not HTML), include **Saved** and **Messages**, date range **All time**, and download the `.zip` when ready.
- **Run.** Source **Instagram**; select the `.zip`.
- **Check.** Saved posts become bookmarks tagged `instagram` with their collections kept in the item's source data; each thread with at most two participants becomes one conversation note (mojibake repaired, photos and videos as attachments with `[image: name]` links), shared reels become bookmarks; group threads are skipped with `group-thread-skipped`. Report whether your export used the `string_list_data`, `string_map_data` or `label_values` layout.

| Run date | Layout | Items in preview | Committed | Skipped | Warnings by code | Bookmarks | Conversation notes | Re-run (new / unchanged / versions) | Minutes | Result |
|---|---|---|---|---|---|---|---|---|---|---|
| | | | | | | | | | | |

### R7. TikTok

- **Obtain.** TikTok > **Settings and privacy > Account > Download your data**, choose **JSON**, request and download the `.zip` (or the `.json`).
- **Run.** Source **TikTok**; select the file.
- **Check.** Favorites and likes become bookmarks tagged `tiktok`, `tiktok-favorites` and `tiktok-likes`; favorite collections and shopping are `list-skipped`. Short links are staged as written and reported `short-link-pending`; after the run a background job resolves them at least 1.1 s apart (up to 3,000 requests); when it finishes the report shows `short-link-unresolved` with a count. TikTok may answer with a challenge page, which counts as unresolved.

| Run date | Items in preview | Committed | Skipped | Warnings by code | Short links pending at commit | Unresolved after the job | Re-run (new / unchanged / versions) | Minutes | Result |
|---|---|---|---|---|---|---|---|---|---|
| | | | | | | | | | |

### R8. Mail (mbox and eml)

- **Obtain.** Gmail: Google Takeout > Mail, choose a label, download the `.mbox`. Thunderbird: select messages, **Save As > File** (`.eml`) or use an add-on for `.mbox`; Apple Mail: **Mailbox > Export Mailbox**. Include one mailbox with threads, one with large attachments and, if you can, one over 100 MB.
- **Run.** Source **Mail (mbox or eml)**; select the `.mbox`, `.eml` or a `.zip` of them.
- **Check.** One note per thread (sections oldest first, the raw `.eml` of each message attached), threads joined by Message-ID, References and In-Reply-To, a message over 25 MiB not held, a thread already in SaveSphere from `save@` or Gmail adopted rather than duplicated (`already-held` in the report), a very large mailbox split with `thread-split`.

| Run date | Source (Takeout / Thunderbird / Apple / other) | Messages | Threads (items in preview) | Committed | Skipped | Warnings by code | Adopted (already held) | Re-run (new / unchanged / versions) | Minutes | Result |
|---|---|---|---|---|---|---|---|---|---|---|
| | | | | | | | | | | |

### R9. Folders of files and Markdown

- **Obtain.** Pick a folder of notes you already have (an Obsidian or Logseq vault, a folder of `.md` files with front matter and images, with relative links and `[[wikilinks]]`). Zip it, or on the desktop app use **Import a folder** (the Phase 29 picker; read-only scan, then it zips and uploads).
- **Run.** Source **A folder of files or Markdown**; select the `.zip`, a single `.md`, or use the desktop folder picker (preview first; nothing is sent until you confirm).
- **Check.** Folders become collections; front matter becomes title, tags and source data; wikilinks and relative links to notes become links, links to local files become attachments (images as `[image: name]` links); unreferenced files become file items; `^id` suffixes are not interpreted; unresolved targets stay as written; `attachment-missing` where a referenced file is absent. Confirm the source folder is untouched.

| Run date | Via (zip / single file / desktop folder) | Files | Items in preview | Committed | Skipped | Warnings by code | Re-run (new / unchanged / versions) | Minutes | Result |
|---|---|---|---|---|---|---|---|---|---|
| | | | | | | | | | |

### R10. Browser bookmarks

- **Obtain.** Chrome or Edge: **Bookmarks manager > ... > Export bookmarks**; Firefox: **Bookmarks > Manage Bookmarks > Import and Backup > Export Bookmarks to HTML**. Export from at least two browsers.
- **Run.** Source **Browser bookmarks**; select the `.html`.
- **Check.** Folders become collections, each bookmark a `bookmark` item that gets a background metadata fetch (give the link-fetch sweep 15 minutes), duplicates within the file are `duplicate-url` (the first one's folder is kept in the item's source data), `javascript:`, `about:` and `place:` entries are `entry-skipped`.

| Run date | Browser | Items in preview | Committed | Skipped | Warnings by code | Metadata fetched after 15 minutes (count) | Blocked or failed (count) | Re-run (new / unchanged / versions) | Minutes | Result |
|---|---|---|---|---|---|---|---|---|---|---|
| | | | | | | | | | | |

## Owed items collected from the milestone entries

Nothing is dropped: each owed item of each [plan entry](PHASE32SS3_PLAN.md#deviations-and-implementation-notes) is listed with its source and the pass that carries it.

| Source | Owed item | Carried by |
|---|---|---|
| 890, 892, 898, 902, 903 | Android on a real phone: the Keystore on a TEE device, OEM battery managers and App Standby, the first unlock after a reboot, real network and TLS throughput, public-CA mode through the worker, the JS bridge call of `putFileRange` and the `privateFile()` rejections, the widget count refresh on screen, the API 29 image and tile call, a non-Pixel launcher, a tile tap on a locked screen, real third-party senders with the two-target share sheet, the `expo-sqlite` crash fix on a device, the trampoline and `takeLaunchRequest()` after an OS kill, the document picker's `content:` copy, the camera permission flow, the capture screen layout | L1 |
| 902, 903, 904 | The merged release manifest of a fresh Gradle build; the WorkManager upload with the app closed; the widget, tile and share target on a device; the Kotlin worker and the two Maestro flows (`.maestro/live/04-capture.yaml`, `04-capture-share.yaml`) never run; `DUDE_REQUIRE_MERGED_RELEASE_MANIFEST` not yet set in CI | L1 |
| 892, 906, 911 | Cloudflare: the API permission names, `keep_bindings` keeping the secret, a first-version secret, Worker CPU limits for 25 MiB on the Free plan, the temporary 4xx the sender sees over 10 minutes, a real forwarded message's `Authentication-Results`, `ON_FAILURE=forward` | L2 |
| 892, 905, 906, 911 | Real mail: DKIM through real DNS (CNAME'd selectors, multi-string TXT, rotation, 1024-bit keys, a forwarder that breaks the signature), SPF and DMARC of a real forwarder, 5 to 10 real messages, a 20 MiB message end to end, two concurrent 25 MiB parses, the `systemTxtResolver` | L2, L7 |
| 907, 911 | Gmail: the consent screen in Testing and production status, the redirect URI registration, `gmail.readonly`, a real label and thread capture, history 404 shape, whether a reply inherits the label, `threads.get(minimal)` size, the 7-day Testing expiry | L3 |
| 892, 908, 911, 918 | Microsoft: the app registration and the redirect URI, `consumers`, `organizations` and `common` behaviour, a locked-down tenant's refusal text and AADSTS codes, `48:notes` and the member-list fallback, the category `$filter` plus `$orderby`, the delta 410 shape and `ImmutableId` across a folder move, refresh-token rotation timing, the Teams `lastModifiedDateTime` filter, OneNote and Teams self-chat imports, ink, a real 429 | L3, R3, R5 |
| 909, 911 | IMAP: Gmail app password and `[Gmail]/All Mail`, Outlook.com basic-auth retirement, Fastmail, Dovecot (UIDVALIDITY after a rebuild, special-use `LIST`, large mailbox), a real STARTTLS server, a LAN server with `allowSelfSigned`, memory with a near-25 MiB message, servers that drop idle sockets | L3 |
| 910, 911 | Watched folders on OneDrive Files On-Demand, network drives and SMB, a very large real tree, real antivirus and indexer locks, a real link out of the root, DUDE started at sign-in and the catch-up after a real shutdown, the start-at-login prompt in a packaged build, a real second-version drain to a live Hub | L4 |
| 919, 920, 921, 922 | The mirror and the external editor on a real Windows desktop: the Recycle Bin, reserved names, long paths, case-only renames, real editor saves (VS Code, Notepad, Obsidian) with their temp-rename and backup behaviour, OneDrive and SMB folders, the default-app lookup with no `.md` association, antivirus or OneDrive on the temp folder | L5 |
| 899, 900, 901, 907, 908, 909, 910, 913, 919 to 921 | Browser and Electron passes of every new panel and window (layout, keyboard order, focus after step changes, live regions, all themes, contrast modes and forced colors, the real step-up dialog, password-manager behaviour, a real hotkey and Explorer drag into the quick window, the sign-out warning and encrypted IndexedDB in a real browser), the live upload of a large archive | L6 |
| 897, 905, 906, 909, 917, 923 | `hub:compile` bundling `imapflow`, `postal-mime`, `mailauth`, `pdfjs-dist`, `saxes`, `linkedom`; a SEA run of every worker; a worker-process parse of a large export; a 25 MiB message through the real parser; an encrypted-PDF spec | L7 |
| 891, 896, 897, 904 | Linux and Docker runs of the fetcher, the worker model and the `yt-dlp` kill; playlists, login-walled platforms, `ffmpeg` merges, disk-full handling and staging cleanup; the archive fetch is not DNS-pinned | L8 |
| 912 to 918 | A real worker-process parse of each importer's real export, real Evernote, Chrome and Firefox, Thunderbird, Gmail Takeout and Apple Mail, WhatsApp across locales, Instagram `label_values` layout, a live TikTok short-link resolution, real Samsung Notes exports | R1 to R10 |
| 898, 904 | The SS2 DUDE-format import still creates `needs_review` items without an inbox entry; a web audit label for `savesphere.inbox-triaged` is not confirmed; a pairing-code creation failure after a few devices in one test Hub was not diagnosed | Maintenance follow-ups (not gating) |
| 923 | Each `OWED` entry of the audit spec | L1, L4, L6, L7 |

## Results

Fill one row per pass in the commit that runs it. The result cells are blank: no pass has been run.

| Pass | Blocking | Status | Date | Machine and versions | Evidence (counts and words only) | Notes |
|---|---|---|---|---|---|---|
| L1 Android on a real phone | Yes (OEM, API 29 may slip) | Pending | | | | |
| L2 Cloudflare deploy, retry and real `save@` | Yes | Pending | | | | |
| L3 Gmail, Graph and IMAP, real accounts | Per connector | Pending | | | | |
| L4 Watched folders and start at login | Yes | Pending | | | | |
| L5 Mirror and external editor | Yes | Pending | | | | |
| L6 Browser and Electron panels | Yes (themes and screen reader may slip) | Pending | | | | |
| L7 Compiled Hub, 25 MiB message | Yes | Pending | | | | |
| L8 Linux and Docker | May slip | Pending | | | | |
| R1 Samsung Notes | Yes | Pending | | | | |
| R2 Evernote | Yes | Pending | | | | |
| R3 OneNote (personal, work) | Yes | Pending | | | | |
| R4 WhatsApp | Yes | Pending | | | | |
| R5 Teams (work Graph, personal export) | Yes | Pending | | | | |
| R6 Instagram | Yes | Pending | | | | |
| R7 TikTok | Yes | Pending | | | | |
| R8 Mail (mbox, eml) | Yes | Pending | | | | |
| R9 Folders and Markdown | Yes | Pending | | | | |
| R10 Browser bookmarks | Yes | Pending | | | | |
| Final consolidated automated gate | Yes | Recorded in the [plan's gate record](PHASE32SS3_PLAN.md#gate-record) | | | | |

**Closing rule.** The owed passes and real-export runs do not gate 32-SS4 ([PD-201](PHASE32SS3_PLAN.md#pd-201--closure-an-automated-gate-the-owners-real-export-runs-and-owed-live-passes)). A Fail is a defect against Phase 32-SS3 and is fixed as maintenance; a skipped pass stays Pending here, and results are recorded in the commit that runs them, as counts and words only. A Blocking pass still Pending when 32-SS5 closes must be run or explicitly waived by a dated decision before the SaveSphere first-release checklist is ticked.

## Commands

Use Node 24 and npm 11.19; run from the repository root.

| Purpose | Command |
|---|---|
| Full regressions | `npm test`, `npm run lint`, `npm run test:electron`, `npm run test:high-consequence`, `npm run check:generated`, `npm run check:dockerfiles`, `npm run check:portable`, `npm run check:mobile`, `npm run check:inventory` |
| Hub (includes the replay matrix, the importer, hostile, mail, SSRF, ingest-token, capture-replay and vault-leak suites) | `npm run test:hub` (the hostile import suite alone takes about 2.5 minutes) |
| Mirror round trip, watched-folder catch-up, desktop leak | `npm run test:electron` |
| Packages | `npm run test:packages` |
| Android | `npm run test:mobile`, `npm run check:mobile`, `node --test tests/mobile-native-privacy.test.mjs`, the Gradle JVM tests, `maestro test apps/mobile/.maestro/live/04-capture.yaml` and `04-capture-share.yaml` |
| Email Worker source freshness | `node scripts/generate-email-worker.mjs --check` (part of `npm run check:generated`) |
| Data-scope inventory | `node scripts/data-scope-inventory.mjs --check` |
| Production build and cache budget | `npm run build`, `npm run build:hub-web` (both run their `postbuild`: offline map and `check-cache-budget.mjs`) |
| Compiled Hub | `npm run hub:compile` |
| Generated security doc | `node scripts/generate-security-doc.mjs` (must leave `SECURITY.md` unchanged) |
