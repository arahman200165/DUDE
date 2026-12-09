# Phase 32-SS3 implementation decisions

Status: **decisions recorded 2026-12-07 (Milestone 889); spikes complete 2026-12-07 (Milestones 890 to 892, go for all three tracks); Track A (capture core, Milestones 893 to 904) is implemented and its gate is green (2026-12-08); Track B starts at Milestone 905.** Milestone 889 recorded the decisions below and changed documentation only. Milestone 892 amended them with the spike results (marked "Amended by spike, 2026-12-07") and added PD-204. Decisions PD-181 to PD-204 govern the SaveSphere Capture and Inbox work (Milestones 889 to 924):

- the capture contract;
- the `bookmark` type and the inbox;
- quick capture on every surface;
- the Android share target, widget and tile;
- the PWA share target and capture queue;
- the token-only ingest API;
- the SSRF-safe fetcher, the readable-text snapshot and "Archive original";
- `save@<domain>`, Gmail, Outlook and Microsoft 365, Teams and IMAP;
- per-device watched folders;
- the import framework and its ten importers;
- the live two-way Markdown mirror and the desktop external-editor round-trip;
- the office-PC modes.

These decisions refine the program decisions PD-053, PD-096, PD-119, PD-126, PD-127, PD-131 to PD-133 and PD-156 ([SaveSphere program decisions](PHASE32SS_PLAN.md), [32-SS2 decisions](PHASE32SS2_PLAN.md)) after owner Q&A on 2026-12-07 and a review of the as-built Hub, web, desktop and Android code. Where they differ, the refinement wins. Milestone 889 amends the program decisions so no stale rationale remains, and Milestone 892 amends these decisions by the spike results (see [Deviations](#deviations-and-implementation-notes)). The [ROADMAP 32-SS3 entry](ROADMAP.md#phase-32-ss3) sets the scope and exit gate. The Hub keeps a single owner and a single environment (PD-027).

**Out of scope here** (32-SS4 and later, PD-140): OCR, handwriting recognition and transcription (32-SS4 picks the engine and backfills); ink, PDF annotation, canvas and the scanner; owner-defined types, properties and views; the other built-in types (task, journal entry, flashcard, person, event); AI organization and near-duplicate suggestions; reminders and resurfacing; the browser clipper extension itself (Phase 38); the Android `ACTION_EDIT` round-trip (moved out by PD-196); DOCX and EPUB text extraction; thumbnails of captured files; guests. New scope needs a dated PD-140 entry.

**Owner Q&A, 2026-12-07 (locked):**

| Question | Answer |
|---|---|
| Phase structure | One phase in three tracks with gates between them |
| Link items | A `bookmark` type now |
| Inbox model | An untriaged flag, with Needs review folded in |
| `save@` transport | Cloudflare Email Worker push |
| Mail trigger | A label or folder the owner applies; read-only scopes |
| OneNote source | Not sure or mixed: build for both personal and work or school accounts |
| Video archive | A `yt-dlp` the owner installs |
| OCR | Deferred to 32-SS4 |
| Android upload | Foreground, plus one WorkManager job for captures |
| Watcher host | Electron main, plus a catch-up scan |
| Mirror | Chosen notebooks; deletes go to the trash or the Recycle Bin |
| Link content | A readable-text snapshot |
| Office mode | **Full employer-tenant Graph now** |
| Real exports | The owner can produce all of them |
| Watched folders | New and changed files; existing files on opt-in |
| Quick capture | A global hotkey popup that saves to the inbox |
| Duplicates | Bump the original and log "seen again" |
| Import landing | A review collection, not the inbox |
| Ingest callers | Scripts, phone automation, and a bookmarklet or extension |
| PWA sign-out | Warn, then wipe on confirm |

The Phase 32-SS3 acceptance document (`PHASE32SS3_ACCEPTANCE.md`, Milestone 924) will record the automated exit gate, the owner's real-export runs and the owed live passes as a guided script, following the 31E to 32-SS2 convention.

## Decisions

### PD-181 — Sequencing: decisions, spikes with a go/no-go, then three gated tracks

The work runs in this order:

1. Decisions (Milestone 889).
2. Three spikes (890 to 892), ending in a recorded go/no-go.
3. **Track A, capture core** (893 to 904): the capture contract, types and inbox, the ingest API, the fetcher, quick capture, the PWA queue and share target, desktop and Android capture, and the widget and tile.
4. **Track B, mail and folders** (905 to 911): `save@`, Gmail, Graph (Outlook and Teams), IMAP and watched folders.
5. **Track C, import and mirror** (912 to 922): the framework, the ten importers, the mirror and the external editor.
6. The exit suites and the as-built documentation (923, 924).

Each track ends with a gate milestone running that track's suites. A track starts only when the previous track's gate is green.

The go/no-go requires each of these proofs:

- On Android:
  - a `SEND_MULTIPLE` share is copied into app-private storage before the share activity returns;
  - a widget and a Quick Settings tile open the capture screen from a cold start;
  - a WorkManager job can authenticate and upload one queued capture with the app closed (PD-186);
  - a binary chunk streams through `PinnedHubTransport`.
- On the Hub:
  - the safe fetcher blocks the full SSRF matrix;
  - Readability and a server DOM run inside a memory-limited worker;
  - `yt-dlp` runs under the archive sandbox rules;
  - Markdown → Yjs → Markdown round-trips the editor schema;
  - a minimal-diff Markdown apply keeps block IDs.
- For mail and Microsoft:
  - a Cloudflare Email Worker can be deployed through the API and makes the sender retry while the Hub is down (or a fallback is recorded, PD-192);
  - `postal-mime` and DKIM verification work in the Hub worker;
  - Graph reads the Teams self-chat and OneNote on a personal and a work account.

A failed proof is recorded here and is not worked around.

**Spike results and go/no-go (Milestones 890 to 892, recorded 2026-12-07)**

Evidence: [Android part A](spikes/ss3/android/RESULTS_A.md), [Android part B](spikes/ss3/android/RESULTS_B.md), [Hub](spikes/ss3/hub/RESULTS.md) and [mail and Microsoft](spikes/ss3/mail/RESULTS.md); the [spike README](spikes/ss3/README.md) says how to reproduce each. The Android proofs ran on API 35 and 36 x86_64 emulators against a protocol-faithful fake Hub, the Hub proofs on Windows with Node 24.21, and the mail proofs on synthetic messages. No live Cloudflare or Microsoft call was possible.

| Proof | Verdict | Basis |
|---|---|---|
| Android: `SEND_MULTIPLE` is copied into app-private storage before the share activity returns | PASS | A 5-file `SEND_MULTIPLE`, a 20 MiB file and a 300 MiB file (1.38 s, streamed) are copied with SHA-256 equal to the source. The copy survives a force-stop, and a kill mid-copy leaves a `.partial` directory that is never counted complete. Driven by a debug sender; real senders are OWED-LIVE-PASS |
| Android: a widget and a Quick Settings tile open the capture screen from a cold start | PASS with plan change | Both open the route from a dead process once a trampoline activity carries the link: after an OS kill that keeps the task, a direct `PendingIntent` to `MainActivity` replays the old launch intent and drops the new link (3 of 3 wrong), and the trampoline fixes it (3 of 3 right). The API 29 tile path, a non-Pixel launcher and a locked screen are OWED-LIVE-PASS |
| Android: a WorkManager job authenticates and uploads with the app closed | PASS with plan change | A native Kotlin `CoroutineWorker` signing with the Keystore key uploads with the process dead, resumes the same upload session after `kill -9`, creates no duplicate item and handles a lost receipt (`duplicate:true`). Airplane mode, a locked device, Doze and a reboot behave. Headless JS is rejected. Emulator and fake Hub only; a real phone is OWED-LIVE-PASS |
| Android: a binary chunk streams through `PinnedHubTransport` | PASS | 64 MiB in 8 chunks sent as (path, offset, length); the Hub's SHA-256 equals the source; native heap flat (29.9 to 29.8 MB). A wrong certificate or pin fails closed with 0 HTTP requests, and logcat holds no secret. The JS bridge call on a device is OWED |
| Hub: the safe fetcher blocks the full SSRF matrix | PASS with plan change | 86 of 86 tests. The existing guard classified 46 of 52 address literals as non-public; six IPv6 forms are closed in the prototype. DNS rebinding is defeated by pinning the socket to the checked address |
| Hub: Readability and a server DOM run inside a memory-limited worker | PASS with plan change | The spike rated this PARTIAL because DOMPurify cannot run on `linkedom` (it fails open). The pipeline itself passes with `linkedom` (a 5 MiB page in 1.0 s, a 0.9 MB bundle), while `jsdom` fails (a 10.7 MB bundle that does not load, a 5 MiB page that runs out of memory or hangs). DOMPurify is dropped (PD-190). A heap limit alone did not stop CPU hangs: 15 of 44 benchmark rows needed the wall-clock kill |
| Hub: `yt-dlp` runs under the archive sandbox rules | PASS with plan change | 16 of 16 tests. No config, plugin, cookie or environment leak; the process tree is killed on timeout and on the byte cap; 22 hostile hosts are refused before spawning. A real YouTube download works only with a JS runtime. Four plan gaps are folded into PD-191; Windows only |
| Hub: Markdown → Yjs → Markdown round-trips the editor schema | PASS with plan change | 8 of 8 corpus files and a generated 3.2 MB document are fixpoints and valid in the real editor schema (plus 280 fuzz mutations). A 3.2 MB document encodes to 4.38 MB, 104.5% of the PD-161 ceiling (PD-204); the exporter defects are work items in PD-195 |
| Hub: a minimal-diff Markdown apply keeps block IDs | PASS | A one-paragraph edit in 500 blocks changes 1 block, keeps all 500 IDs and `Y.XmlElement`s and emits a 76-byte update (a naive rebuild emits 166,435 bytes). A 280-mutation fuzz and a concurrent merge pass. Overlapping edits to one block fuse instead of conflicting (detected before `mergeText3`, PD-195) |
| Mail: a Cloudflare Worker deploys through the API and makes the sender retry | PARTIAL, OWED-LIVE-PASS | The Worker source, the REST deploy requests (`--dry-run`) and 10 Worker tests are verified by running. Retry behaviour is documented by Cloudflare (a thrown error gives a temporary 4xx, `setReject` a permanent 5xx) and was not observed: no Cloudflare token |
| Mail: `postal-mime` and DKIM verification work in the Hub worker | PASS | `postal-mime` 4.2.1 in a limited worker parses every fixture class including a 25 MiB message, rejects every MIME bomb in under 200 ms and is killed by the parent timeout on a CPU spin. DKIM (RSA and Ed25519, 22 cases) verifies with `mailauth` 8.2.0 in strict mode. Synthetic mail only |
| Microsoft: Graph reads the Teams self-chat and OneNote on a personal and a work account | PARTIAL, OWED-LIVE-PASS | No live Graph call. Documented: Teams chat APIs are unsupported for delegated personal accounts, so that half cannot pass (plan change, PD-192), and the work-account self-chat is anecdotal. OneNote with `Notes.Read` is documented for both account types. A typed client passes 17 tests against a local fake |

**Decision: GO for all three tracks**, with the plan changes recorded in PD-182, PD-184 to PD-186, PD-190 to PD-192, PD-195 to PD-197 and the new PD-204. No fallback was triggered. The **owed live proofs** are the Cloudflare deploy and the sender-retry check, Graph reads on one personal and one work or school account, and the real-phone passes (the consolidated list is in the Milestone 892 entry under [Deviations](#deviations-and-implementation-notes)). They do not block starting Track A. Each blocks only the live confirmation of the milestone it names: the live deploy confirmation at 906, the Graph live checks at 908 and 918, and the device pass at 903.

Gates run roughly every four commits (marked ⟂): `npm run lint`, `npm test`, `test:hub`, `test:electron`, `test:packages`, `test:high-consequence`, `test:mobile`, `check:mobile`, `check:dockerfiles`, `check:generated` and `check:inventory`. After `ng build`, the direct routes `/savesphere` and `/savesphere/inbox` are hard-navigated.

### PD-182 — A `bookmark` built-in type now; conversations and email stay notes

This amends PD-156: 32-SS3 adds **`bookmark`** to the closed item-type enum in `@dude/savesphere` and to the `items.type` CHECK.

- **Migrations.** Adding the type needs a table-rebuild migration in each store:
  - `savesphere.db` 0015;
  - the desktop replica (`savesphere-replica.db` version 2);
  - the Android replica (`dude-mobile.db` migration 3).
- **Bookmark fields.** A bookmark keeps its URL fields in a `bookmarks` table: `url`, `normalized_url`, `final_url`, `site_name`, `description`, `icon_sha256`, `image_sha256`, `fetch_state`, `fetched_at`, `archive_state`.
- **Notes body.** A bookmark also has an ordinary Yjs document for the owner's own notes, so the editor, history and search work unchanged.
- **Conversations and email threads** (WhatsApp, Teams, Instagram DMs, email) are **notes**:
  - a structured body: one heading per message group, with sender and time as text;
  - the raw source as an `original` attachment;
  - a `source_meta` JSON column on `items` that holds importer and channel fields (front-matter keys, message IDs, the chat name) until 32-SS5 turns properties into a first-class feature.
- **PDF imports** (Samsung Notes) are `file` items with the PDF as the original.
- **Images.** The editor schema has no image node. For 32-SS3, images (clipped pages, mail inline images, importer media) are stored as attachments and shown and serialised as links, `[image: name]`, that point at the attachment. Adding an `image` node is a schema change that touches every client; it is recorded as a dated PD-140 deferral to 32-SS4 or 32-SS5 (2026-12-07, Milestone 892; [program decisions](PHASE32SS_PLAN.md#dated-scope-entries-pd-140)). *Amended by spike, 2026-12-07.*

Further types still arrive with the phase that needs them.

### PD-183 — The inbox: an untriaged flag, with Needs review folded in

This supersedes PD-160's interim list. `items` gains three fields:

- `inbox_at`: set means untriaged;
- `inbox_reason`: a closed set of `capture`, `duplicate`, `needs-review` and `import-report`;
- `snoozed_until`.

**What enters the inbox.**

- Every capture from any channel lands with `inbox_at` set.
- Items the owner creates inside the app (New note, New file item) skip the inbox.
- Conflict copies and deleted-edit items (PD-159) enter with reason `needs-review`.

**How an item leaves.** Filing it into a notebook, adding a tag, archiving it, trashing it or pressing **Done** clears `inbox_at`. Bulk forms of every action exist.

**Snooze.** Snooze hides an item until a date. The filter applies the snooze when the inbox is listed, so it needs no job.

**The inbox view.**

- It is newest first, with filters on source channel, type and date.
- It has tabs **All**, **Duplicates** and **Needs review**, plus the duplicate badge (PD-185).
- A **Waiting to upload** section lists captures still in the local queue (PD-184).
- Home shows the inbox count, and Quick capture is a Home panel.

**Replicas.** `inbox_at` and `snoozed_until` are last-writer-wins metadata fields, carried by `item.update` and the feed, so desktop and Android can triage offline. PD-160's Needs review Home panel becomes the inbox panel.

### PD-184 — One capture contract, one Hub capture service, three credentials

**The envelope.** Every channel produces a `CaptureEnvelope`, defined in `@dude/savesphere` with its TypeBox schema in `packages/contracts/src/hub/savesphere-capture.schema.ts`. It carries these fields:

- an idempotency key;
- the channel, from a closed enum: `quick`, `share-android`, `share-pwa`, `drop`, `ingest`, `mail-forward`, `gmail`, `graph-mail`, `teams`, `imap`, `watch-folder`, `bookmarklet`;
- the source: device ID, account, source URL or source ID;
- the client time;
- an optional title;
- text, at most 256 KiB;
- a URL;
- files, as completed upload IDs;
- an optional owner remark.

**Idempotency keys.** A client generates a UUIDv7 key and keeps it across retries. A server-side channel (mail, watched folders, importers) derives it as the SHA-256 of `channel:sourceId`, for example Gmail's message ID or a watched folder's device, path and content hash.

**The Hub builds every captured document.** Captured text and Markdown become a Yjs state on the Hub through a new `markdownToDoc` in `@dude/savesphere-doc`, written in 64 KiB transactions (PD-161). Android never runs Yjs (PD-173), and no client has to.

**Receipts.** A `capture_receipts` table (key, item, channel, outcome, time) makes a replay return the first answer: the first post answers 201 and a replay of the same key answers 200 with `duplicate:true`, in both cases with `{ itemId, key, channel, outcome, duplicate }`. A client treats any 2xx as done. Files go in as completed upload IDs, and their names and MIME types come from the upload session (`name` and `mime`, set when the session is created). *Amended by spike, 2026-12-07: the 201/200 contract is the one the Android spike's fake Hub implements; the real route is built at Milestone 895.*

**Routes.** There are three, all calling the same `CaptureService`:

- `POST /api/v1/savesphere/captures` with the owner session, for Hub web;
- the same path with the device credential and the `savesphere` category, for the desktop Agent and Android;
- `POST /api/v1/ingest/captures` with an ingest token holding `ingest:capture`.

**Uploads.** Captured files ride the SS1 resumable uploads.

- `UploadPrincipal` widens from owner-only to `owner | device | ingest`, and an upload is consumable only by the principal that created it (another principal gets a 404).
- **This is real work, kept in Milestone 895.** Uploads are owner-only today: all five upload routes use `requireOwner`, a device token gets 403, and `UploadPrincipal` is `{ kind: 'owner' }`. The widening adds a device preHandler that checks the `savesphere` category and keeps the chunk route's raw-stream parser. *Amended by spike, 2026-12-07.*
- Ingest uploads live under `/api/v1/ingest/uploads/*`, because that namespace is token-only. They need `ingest:upload`.
- Device uploads need the `savesphere` category.

**Local queue first.** Captures are written to a durable local queue before any network call, and are acknowledged locally in under 200 ms. While they wait they show in the inbox's Waiting to upload section with the PD-164 vocabulary (`locally saved` → `pending upload` → `saved to Hub` or `failed`). They become real items only when the Hub answers. **No channel ever writes into the vault** (PD-138); the vault-leak suite grows a capture case for each channel.

### PD-185 — Exact dedupe: bump the original and log "seen again"; never merge

**Dedupe keys.**

- SHA-256 for files.
- The normalized URL for bookmarks. The normalizer lives in `@dude/savesphere` and is pure and tested. It:
  - lowercases the scheme and host;
  - drops default ports, the fragment and a closed tracking-parameter list (`utm_*`, `fbclid`, `gclid`, `igsh`/`igshid`, `si`, `mc_*`, `ref_src`, and others);
  - resolves known short-link hosts through the fetcher and keeps the final URL.
- The Message-ID for mail.
- The source ID for importers.

**Retries and repeats.**

- The same idempotency key is a retry and returns the first receipt.
- A different key with the same dedupe key creates **no new item**:
  - a `capture_events` row records the new channel, source and time on the original;
  - the original goes back into the inbox with reason `duplicate` and a "Duplicate of an existing item" badge;
  - any text the new capture carries is appended to the original's document as a dated "Captured again" block.

Nothing is merged automatically, and near-duplicates are 32-SS5 AI work.

### PD-186 — Android capture: a separate SaveSphere path, a file-based queue, widget and tile, one WorkManager job

This resolves two rows of the as-built table: the Android share target ("2 MiB in memory, never persisted") and the Android manifest and background work. The Milestone 890 spike proved the design on emulators and its decisions are folded in below (*Amended by spike, 2026-12-07*; [part A](spikes/ss3/android/RESULTS_A.md), [part B](spikes/ss3/android/RESULTS_B.md)).

**Separate path.** The tool share path keeps its rule unchanged. A share now opens a sheet with **Save to SaveSphere** (the default when the SaveSphere category is on) and **Open in a tool**. The old `MainActivity` SEND filter and the new share activity both match `text/plain`, so unless the old filter is narrowed the system share sheet lists two DUDE targets. Milestone 902 decides this; the spike's suggestion is that only the new activity keeps the filter and forwards "Open in a tool" to the existing JS path.

**The SaveSphere path.**

- `SaveSphereShareActivity` (exported) adds `ACTION_SEND` and `ACTION_SEND_MULTIPLE` with the MIME filter `*/*`, for SaveSphere only. It uses a translucent theme and a worker thread, because `Theme.NoDisplay` must finish before `onResume` and cannot wait for a copy, with `taskAffinity=""`, `excludeFromRecents` and `configChanges` so a rotation cannot kill the copy. It stays alive until the copy ends, because the temporary read grants die with it.
- It copies every `content:` URI into an app-private **file-based queue** (`savesphere-capture/<key>/envelope.json` plus the files) before the activity finishes, with no size cap beyond free space.
  - The key is a UUIDv7 assigned at intake.
  - A `.partial` marker is written first. Files stream through a 64 KiB buffer, with SHA-256 computed in the same loop and an `fsync` per file. The envelope is written to a temporary file and moved into place atomically, then the marker is removed.
  - A capture is complete when its envelope exists and no `.partial` marker does. A startup sweep removes older `.partial` directories (the age is chosen at Milestone 902).
  - Display names are sanitised (no separators or control characters, no leading dots, a length cap, an index prefix).
- The queue is file-based rather than SQLite so a Kotlin worker can read it without passing the JS serial gate.

**Capture surfaces.**

- A **capture screen**: text, link, photo through the existing camera, and files through the Photo Picker and the document picker (both need no permission). This is also where attaching files from the phone arrives (the end of PD-174's view-only rule).
- A **home-screen widget** (`AppWidgetProvider`, receiver not exported) with Note, Link and Photo actions and a "N waiting" count.
- A **Quick Settings tile** (`TileService`, protected by `BIND_QUICK_SETTINGS_TILE`).
- The widget and the tile open `dude://savesphere/capture?mode=…` (`note`, `link` or `photo`) and the share activity opens `…?shared=<key>`. **None of them starts `MainActivity` directly.** Each goes through a non-exported trampoline, `SaveSphereLaunchActivity` (no UI, `noHistory`), which holds the requested link in process memory. JavaScript pulls it with `takeLaunchRequest()` (a hook mounted once in `WorkbenchNavigator`, so only after storage has opened, and again on every AppState `active`) and navigates. The reason is measured: after an OS kill that keeps the task, a direct `PendingIntent` makes Android replay the task's old launch intent and drop the new link (3 of 3 wrong), and the trampoline makes it 3 of 3 right. The same hole affects the PD-091 tool share and every `dude://` link today; the trampoline fixes them too.
- The capture route validates its parameters strictly (`mode` in `note|link|photo`, `shared` a UUIDv7; anything else opens the bare route) and treats "no launch request and no parameters" as valid. Milestone 902 amends the `apps/mobile/AGENTS.md` rule "navigation-only, no query payloads" for the capture link: it carries only a fixed mode word or an opaque queue key, never content.
- A force-stopped app has a dead widget until it is opened once (Android cancels its PendingIntents); this is documented as a known limitation.
- A new config plugin `with-savesphere-capture.cjs` declares the share activity, the widget receiver, the tile service, the trampoline and the component strip below. `mobile-native-privacy.test.mjs` asserts them exactly.

**Uploads.** **One uploader.** The capture screen schedules the job (`scheduleCaptureUpload`) and observes the queue; it does not upload itself, because two uploaders on one directory would race and create duplicate sessions, and the worker starts within about a second of an intake. What remains is sent by **one WorkManager one-time job** (a `OneTimeWorkRequest` with a network constraint, **not expedited**, so no foreground service), and the next app open reschedules it. This amends PD-096 for **captures only**; replica sync stays foreground-only. The JS `uploadFileResumable` path stays for uploads outside the queue (the Hub attach flow).

**The job's authentication (decided by the spike at Milestone 890: design (i)).** The job is a **native Kotlin `CoroutineWorker`** in `apps/mobile/modules/dude-hub` that signs the Hub's device challenge with the existing `DeviceIdentity`: an Ed25519 seed wrapped by an AES-256-GCM Android Keystore key (alias pattern `dude.ed25519.wrap.<scope>.<uuid>`). That key requires no user authentication and no unlocked device, so a locked-but-booted device runs the job. Before the first unlock after a reboot it cannot, because credential-encrypted storage is unavailable (reasoned from the storage model, not tested). The worker keeps the `ddt_` session token in memory only.

- **Headless JS is rejected.** It needs an entry-point change, puts SQLite and the known expo-sqlite crash family on the critical path, and costs a Hermes runtime for a few HTTP calls (the UI process measured 266 MB RSS against 203 MB for the worker-only process).
- The foreground-only fallback is not needed, but its pieces stay: the next app open reschedules the job and the widget shows the waiting count.

**The target file.** The worker cannot read SQLite, so JavaScript writes `dude-uploader/target.json` into the no-backup files directory: the Hub URL, the pins, the public-CA domain, the device ID, the Hub instance ID and the key reference, with nothing beyond what the Kotlin side already holds. JS writes it on enrollment and on every enrollment save that changes pins or authority, rewrites it after every trust refresh (the worker fails closed on a stale pin and stops), and clears it on disconnect and re-pairing.

**Worker rules.**

- A signing or key failure (a deleted or invalid key) is "device refused": the run stops and the queue is kept.
- Every 401 or 403 (including a 403 from an upload route when the device lacks the `savesphere` category), an authority mismatch and a pin mismatch stop the run with success and keep the queue. They never mark a capture failed, because only the app can repair them.
- A 4xx for a capture other than 401 and 403 writes `failed.json`; the UI shows it with retry and discard. An I/O error and a 5xx, 408 or 429 retry with backoff.
- Stopping cancels the in-flight call (`Call.cancel()`); the loss is at most one idempotent chunk.
- The session token is refreshed before `expiresAt` minus 60 s and its authority epoch is checked; a 401 mid-upload re-authenticates once and resends the chunk.
- Enqueueing uses a policy that never lets backoff delay a new share: an intake replaces the work unless it is running, an app open replaces it, and backoff has a short cap.
- **Idempotency.** The queue key is the capture's idempotency key. `upload-state.json` holds each file's `uploadId` and `done` flag. After a kill the worker reuses the same upload session, sends only the missing chunks (each with `x-chunk-sha256`) and posts the same key, so no duplicate item appears. The directory is deleted only after a 2xx receipt.
- One HTTP client per run.

**Limits, stated plainly.** Doze defers the job to a maintenance window, and App Standby restriction or an OEM battery manager can delay it for hours; the widget count and the next app open are the fallback. A run has a 10-minute window (about 1.5 GiB at the emulator's 2.6 MiB/s); a larger capture resumes at chunk granularity on the next run and is never lost, and the UI shows "uploading, N of M chunks" from `upload-state.json`.

**Binary transport.** `PinnedHubTransport` gains streaming binary bodies. `src/hub/native.ts` **keeps refusing real byte arrays**, so bytes never cross the JS bridge. A native call takes a file path, an offset and a length (`putFileRange`, with `sha256Range` for hashing) and streams that range through a 64 KiB buffer with an exact `Content-Length`. JavaScript passes a file-range marker (an empty `Uint8Array` registered in a `WeakMap`), so the portable `uploadFileResumable` runs unchanged.

- The native side validates: the path must match `/api/v1/(ingest/)?uploads/<id>/chunks/<n>`, the token must be a `ddt_` bearer, the only extra header is `X-Chunk-SHA256`, a range is at most 32 MiB, and files are read only from `savesphere-capture` or the cache directory.
- The TLS pin is enforced as for every call and fails closed (`tls-pin-mismatch`). Public-CA mode uses the same path; the spike did not exercise it, and its failures (`tls-public-ca-untrusted`) must not trigger the stale-pin stop.
- This closes the SS1 "mobile uploads are not wired" note.

**Permission decision (security, recorded here; verified on the merged release manifest):**

- No new runtime (dangerous) permission.
- WorkManager 2.12.0 merges the normal permissions `WAKE_LOCK`, `RECEIVE_BOOT_COMPLETED` and `FOREGROUND_SERVICE` (and `ACCESS_NETWORK_STATE`, already present). It adds **no typed `FOREGROUND_SERVICE_*` permission**.
- `WAKE_LOCK` and `RECEIVE_BOOT_COMPLETED` are accepted and added to `allowedPermissions`. `RECEIVE_BOOT_COMPLETED` is kept, because WorkManager's reschedule after a reboot needs it (stripping it was considered and withdrawn).
- `FOREGROUND_SERVICE` is stripped with `tools:node="remove"`, and so is the `androidx.work.impl.foreground.SystemForegroundService` component, so a mistaken expedited or foreground request fails closed.
- The final permission set is `ACCESS_NETWORK_STATE`, `CAMERA`, `INTERNET`, `RECEIVE_BOOT_COMPLETED`, `VIBRATE` and `WAKE_LOCK`, plus the own-package `DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION` that androidx.core already merges.
- The exported components are `MainActivity`, `SaveSphereShareActivity`, `SaveSphereTileService` and WorkManager's `SystemJobService`, plus the existing `DUMP`-protected receivers. The widget receiver and the trampoline are not exported.
- The exact-allowlist assertion in `mobile-native-privacy.test.mjs` is updated at Milestone 903, with a check of the real merged release manifest.
- The spike patches `spike-a.patch` and `spike-b.patch` (in `docs/delivery/spikes/ss3/android/`) are the starting point for Milestones 902 and 903.

### PD-187 — PWA share target and capture queue on the Hub build only; PD-053 amended for the queue

**Share target.**

- `scripts/generate-web-manifest.mjs` emits a Hub-only manifest (`manifest.hub.webmanifest`, linked by `index.hub.html`) with a POST multipart `share_target`. The Pages companion stays anonymous and has no share target and no queue.
- `apps/hub/web-static/hub-worker.js` gains a handler for exactly that POST. It writes the shared payload into the queue and redirects to `/savesphere/capture?shared=<key>`.
- `core/offline/AGENTS.md` is amended accordingly: the Hub worker may write the capture database, and nothing else, and it still never writes a cache.

**The queue.**

- It is its own IndexedDB, `dude:v1:savesphere-capture`, added to `KNOWN_INDEXED_DB_NAMES`. It is never `dude:v1:savesphere-cache`.
- Entries are encrypted at rest with a per-browser, non-extractable AES-GCM `CryptoKey` kept in the same database.
- Each entry is tagged with a hash of the owner ID.

**PD-053 is amended for SaveSphere's queue:**

- **Sign-out** with unsent captures shows "N captures haven't uploaded yet" with **Upload now**, **Export as a file** and **Discard and sign out**.
- **A 401** keeps the queue until the same owner signs in.
- The queue is wiped when a different owner signs in, by Clear all data, or after 30 days.

The read cache (PD-172) is unchanged.

### PD-188 — Quick capture on desktop and web

**Desktop.**

- A **global hotkey** (default `Ctrl+Alt+N`, changeable, stored in the device document like `quick-launcher-hotkey`) opens a compact capture window modelled on `quick-launcher.ts`. It takes typed text, a pasted URL (which becomes a bookmark) or dropped files. Enter saves to the inbox and closes the window. Nothing asks for a destination.
- The tray menu and the palette command `savesphere:capture` open the same window.
- `GlobalDropRouter` gains a SaveSphere target: a drop on the SaveSphere destination or on the Quick capture panel captures instead of routing to a tool.

**Web.**

- The palette command, a lazily loaded (`@defer`) Quick capture Home panel, and a drop zone on `/savesphere` and the inbox.
- `/savesphere/capture` is the full-page form the share target and the bookmarklet use.

**Desktop offline.** Captures go to a `capture_queue` in the Agent's replica (version 2), with staged files in the replica blob store. The Agent posts envelopes and uploads with the device credential when online. This lifts the SS2 rule that the desktop replica cannot create file items, for captures only.

### PD-189 — The ingest API: capture scopes, the token UI, the bookmarklet and extension origins

**Scopes.** `INGEST_SCOPES` grows from `ingest:ping` to:

- `ingest:capture`: text and URL;
- `ingest:upload`: files;
- `ingest:mail`: the mail route only, held by the Email Worker's token.

A token minted before 32-SS3 never gains a scope. Tokens are still hashed, shown once, revocable, never accepted from cookies, never able to reach the vault or step-up, and audited.

**Rate limits.** The rates are revised: captures stay at 60 per minute (burst 20) per token; mail is 120 per minute; uploads are counted per chunk at 600 per minute.

**Token management.** It gets a Hub web screen under Settings > SaveSphere > Capture tokens (name, scopes, expiry, last used, revoke). Each new token shows copyable `curl` and PowerShell examples and a Tasker recipe.

**Bookmarklet.** It opens the Hub's own `/savesphere/capture?url=&title=&text=` in a popup, using the owner session, so no token ever enters a third-party page and no CORS is needed.

**Browser extension.** An owner-managed allowlist of exact extension origins (`chrome-extension://<id>`, `moz-extension://<uuid>`) may call `/api/v1/ingest/captures` and the ingest uploads with a bearer ingest token. For those origins only, the Hub answers CORS with that exact origin and no credentials mode, and the request guard's cross-site bearer refusal is lifted for ingest routes only. This is the dated decision that SS1 asked for in `apps/hub/AGENTS.md`. The extension itself is still Phase 38; 32-SS3 ships the server allowance, its spec and the allowlist UI.

### PD-190 — The SSRF-safe fetcher, link metadata and the readable-text snapshot

*Amended by spike, 2026-12-07 ([Hub spike](spikes/ss3/hub/RESULTS.md)).*

**Placement.** `apps/hub/src/backup/destinations/s3/endpoint-guard.ts` is lifted into a shared `apps/hub/src/net/safe-fetch/` module, and S3 keeps using it. It implements every rule in [CAPTURE_AND_IMPORT § Security](../savesphere/CAPTURE_AND_IMPORT.md). The lift **extends** the guard:

- It adds the six forms the existing classifier calls public: 6to4 (`2002::/16`), Teredo (`2001::/32`), site-local (`fec0::/10`), SIIT (`::ffff:0:a.b.c.d`), discard (`100::/64`) and local-use NAT64 (`64:ff9b:1::/48`).
- It has a neutral error type and message (today's text says "The S3 endpoint"), exposes `isPublicAddress`, and tries every checked address in order.
- A host-name denylist (`localhost`, `*.localhost`, `*.local`, `*.internal`) is added as defence in depth.
- The prototype's test-only private-address option does not exist in production code; tests use a separate factory.

**Limits.**

- `http` and `https` only, on ports 80 and 443, with userinfo refused.
- The fetcher resolves DNS itself and refuses if any resolved address is not public (private, loopback, link-local, CGNAT, unique-local, multicast, unspecified, metadata, IPv4-mapped and NAT64 forms, the six forms above, and decimal, octal and hex literals).
- **It pins the socket to the checked address** (a lookup that returns only that address), so the resolver is consulted once and DNS rebinding is defeated. SNI, `Host` and TLS verification stay on.
- At most 5 redirects, each checked again in full.
- 10 s in total, over DNS, every hop and the body.
- 5 MiB for HTML, 5 MiB per image, 512 KiB per icon, counted by `Content-Length` and again while streaming.
- No cookies, no credentials and a generic user agent. `Accept-Encoding: identity` is sent and a compressed reply is refused (a decompression-bomb surface). If real pages are lost, decompression through `zlib` streams with the cap counted on decompressed bytes is the fix.
- Blocked fetches are audited with the reason, host and hop, never the URL.

**Jobs.** Fetching runs as queue jobs in the worker pool:

- `capture.fetch-metadata`: OpenGraph, Twitter card and HTML metadata, icon and preview image stored as blobs with role `derived`;
- `capture.readable-text`: for article-like pages, a Readability extraction over a server DOM, converted to Markdown and stored as a **derived artifact** whose passages enter FTS (the item becomes searchable and survives link rot).

Video and social pages get metadata only. No scripts and no full-page HTML are kept.

**Extraction rules.**

- **Pre-scan.** A linear scan of the raw HTML, before any DOM exists, refuses a document with more than 120,000 tags, nesting deeper than 400, more than 200 attributes in one tag or a tag over 1 MiB (3.6 ms on 5 MiB).
- **Isolation.** Extraction runs in a child process with a 256 MB heap limit **and** a wall-clock kill by the parent. A heap limit alone did not stop CPU hangs: 15 of 44 benchmark rows needed the kill.
- **One DOM, one converter.** The DOM is `linkedom`. Readability runs on its live element (`serializer: el => el`, with `maxElemsToParse` as a second line). A hand-written **allowlist HTML-to-Markdown converter is also the sanitizer**: it emits text and Markdown syntax only for known tags, drops script, style, noscript, template, iframe, object, embed, svg, math, forms and media with their content, accepts link and image targets only for `http` and `https` (and `mailto` for links) after stripping control characters and whitespace, escapes text so it cannot become HTML, and stops at 150 nested levels. The output is text, so mutation XSS does not apply, and nothing stores or serves HTML.
- The same DOM and converter serve pages and HTML mail (PD-192). The XSS fixtures of both spikes (29 hostile vectors) become the converter's tests at Milestone 905.
- **DOMPurify and jsdom are dropped.** DOMPurify cannot run on `linkedom` and returns its input unchanged (it fails open); `jsdom` bundles to 10.7 MB, does not load in a single-file build, and fails the 5 MiB page proof. This supersedes the mail spike's `jsdom` and DOMPurify recommendation. If a later feature must serve sanitized HTML, `jsdom` with DOMPurify, an `isSupported` assertion, a 1 MiB input cap and a `data:` hook come back by a dated decision.

**`derived_artifacts`.** The table (source SHA-256, processor ID and version, parameter hash, time; idempotent on source, processor and version) arrives in 0016. It is the processing pipeline's base (PD-198).

**Dependencies.** `@mozilla/readability` 0.6.0 and `linkedom` 0.18.15 (about a 0.9 MB bundle). No DOMPurify, no `jsdom` and no Markdown-converter library (`turndown` drops tables and pulls a second DOM).

### PD-191 — "Archive original" uses a `yt-dlp` the owner installs

*Amended by spike, 2026-12-07.*

The per-item toggle on video and social bookmarks runs a `capture.archive-original` job **only when the owner has installed `yt-dlp`** and set its path in Hub settings. DUDE never bundles or downloads it, and it records the detected version (only a `YYYY.MM.DD` answer to `--version` is accepted, so a wrong executable is refused).

**Owner-set runtimes.** The owner also sets the path of a JavaScript runtime and of `ffmpeg` in Hub settings, because the sandbox hides `PATH`.

- Real YouTube downloads work only with a JS runtime configured (passed as `--js-runtimes <name>:<path>`). Without one the item states "needs a JavaScript runtime". `--remote-components` stays refused, because it fetches and runs code from GitHub.
- Without `ffmpeg`, YouTube quality is capped at the single progressive format.

**Runtime rules.**

- The job runs `yt-dlp` with a fixed argument list (the prototype's `buildArgs` is the starting point) that includes `--ignore-config` and **`--no-plugin-dirs`**: `--ignore-config` does not stop plugins, and a poisoned plugin ran with it alone. A spec asserts both flags. It never uses cookies, sign-in or browser cookie import. The normalised URL is one argument after `--`.
- It runs only for hosts on a closed list of video platforms, after a pre-resolution check of the entry host with `isPublicAddress`.
- It runs with no shell, a scrubbed environment and a job-owned staging directory (home, application-data and temporary paths all point inside it), under a size cap (default 2 GiB, owner-adjustable) and a 30-minute limit.
- **The byte watcher is the cap.** It polls the output and yt-dlp temporary directories (not the PyInstaller unpack directory) every 200 ms. `--max-filesize` is a second line only: it does nothing for a stream of unknown length.
- On a timeout or the cap the whole process tree is killed: `taskkill /T /F` on Windows, and on Linux a process-group kill (`detached: true`, signal `-pid`), which is a work item at Milestone 897 because only Windows was tested.
- Exit code 101 (from `--max-downloads 1`) is success when a non-partial file exists.
- The result is a blob with role `original` (never thinned, PD-130), named by its hash; the file names yt-dlp chose are not trusted.

**When it can't run.** Without `yt-dlp`, without a JS runtime for a platform that needs one, or when the platform refuses, the item states why ("needs yt-dlp", "needs a JavaScript runtime", "not available without signing in").

**Threat notes.**

- `yt-dlp` makes its own network connections outside the SSRF fetcher, including to CDN hosts the platform redirects to. That is mitigated by the host list and a pre-resolution check of the entry host, not eliminated.
- The owner is responsible for the platforms' terms.

The documentation says both plainly.

### PD-192 — Mail: a `save@` Cloudflare Email Worker, Gmail, Microsoft Graph and IMAP; one mail pipeline

*Amended by spike, 2026-12-07 ([mail and Microsoft spike](spikes/ss3/mail/RESULTS.md)).*

**One pipeline.** Every mail channel feeds one `MailCaptureService`. `postal-mime` 4.2.1 parses the message in the worker pool, one message per job, with its default limits (nesting depth, header size, part count), a 25 MiB input cap before the worker starts and a wall-clock timeout (15 s) enforced by the parent.

- `resourceLimits` bound the JS heap, not attachment bytes: a 25 MiB message parsed under a 48 MB old-generation cap, and a parse costs about 120 to 145 MB RSS with DKIM adding about 170 MB. So **mail-worker concurrency is capped at 1 or 2.**
- A message the parser rejects is an audited drop and an owner-visible "unparseable mail" record, never a retry.

**Threads.** Each message is grouped into its thread by `References` and `In-Reply-To`, and a thread is **one note**:

- a new message appends a section and bumps the inbox;
- the HTML becomes Markdown through the allowlist converter of PD-190 (remote images are never loaded; inline `cid:` images and attachments are links to the attachment, PD-182) and then rich text through `markdownToDoc`;
- the raw `.eml` is an `original` attachment, and the mail's attachments become attachments;
- the Message-ID is the dedupe key.

**`save@<domain>`.**

- Cloudflare Email Routing hands the message to a small Worker. Its source lives in the repo and is deployed by a Hub admin action through the Cloudflare API: a zone lookup, a check that Email Routing is on, a multipart module upload, the `INGEST_TOKEN` secret, a rule lookup and a rule create or update (a re-run updates). The owner enables Email Routing once in the dashboard; the deploy never does.
- **Owner needs.** The owner pastes a short-lived API token scoped to one account and one zone, used once and not stored: Account `Workers Scripts Write`, and Zone `Email Routing Rules Write`, `Zone Read` and `Zone Settings Read` (plus a rules-read permission if token creation offers one). The exact names are confirmed at the live run.
- **Contract.** The Worker posts to `POST /api/v1/ingest/mail` the raw `message/rfc822` body with the headers `x-dude-envelope-from`, `x-dude-envelope-to`, `x-dude-raw-size` (a byte-count integrity check) and `x-dude-cf-auth`. It holds an `ingest:mail` token as a Worker secret binding. This route has its own body limit, 25 MiB, which is Email Routing's maximum.
- **Retry.** The Worker throws on every transient failure (a Hub 5xx, a network error, a timeout, 401, 403, 429), and Cloudflare then gives the sender a temporary 4xx so the sender retries by its own policy. It calls `setReject`, a permanent 5xx, only for a 413. The Hub answers 2xx for mail it drops, so there is no backscatter, and it is idempotent on the Message-ID. A fallback mailbox that the IMAP channel polls is an **optional** `ON_FAILURE=forward` mode, not a requirement. The rule is Cloudflare's documented behaviour; the live confirmation is owed (Milestone 906).
- **Authentication.** Cloudflare prepends an `Authentication-Results` field before it invokes the Worker. The Worker reads **only the first** such field, and only when its authserv-id is `mx.cloudflare.net`, and sends its own normalised verdict in `x-dude-cf-auth` (or `unavailable`).
  - The Hub trusts that header only on this route, because the request carries the `ingest:mail` token. It never parses `Authentication-Results` from the raw message, and it ignores the header on every other channel.
  - The Hub verifies DKIM itself from the raw bytes. SPF, and the SPF half of DMARC, come only from the Worker's verdict, because the Hub never sees the connecting IP.
  - **An authenticated sender is a Hub DKIM pass aligned with the From domain, or a Worker-reported `dmarc=pass`.** The owner's **sender allowlist** then applies to the From address. Anything else is dropped, counted and audited.
  - A stolen `ingest:mail` token can post any verdict. Its scope is this one route, it is hashed, revocable and rate limited, and the Hub's own DKIM leg does not depend on it.
- **DKIM.** `mailauth` 8.2.0, imported as `mailauth/lib/dkim/verify`, always with `strict: true`, behind a thin wrapper. The spike's hand-rolled verifier (no dependency, the same 22-case conformance table) is kept as a test oracle and a fallback. A signature with an unsigned tail (`l=`) is never a plain pass: the wrapper records it as `policy` (RFC 6376 section 8.2).
- A disclosure states that Cloudflare handles the mail in transit, as it does the Tunnel traffic.

**Gmail.**

- It reuses the owner's own Google OAuth client from SS1, with an incremental `gmail.readonly` consent per linked Google account.
- It polls through the History API every 5 minutes and watches **one label** (default `SaveSphere`). Applying the label captures the whole thread, and later replies in it are added.
- It never modifies the mailbox.
- Setup warns that a client left in Google's "Testing" status expires refresh tokens every 7 days and that an unverified client shows a one-time warning.

**Microsoft Graph.**

- One connector serves personal accounts **and employer tenants**. PD-127 is amended: employer-tenant Graph is first-class in 32-SS3 by the owner's decision.
- **Outlook:** `Mail.Read` on one folder or category. Delta is per folder, and a category cannot be a server-side delta filter (only `receivedDateTime` filters exist), so delta runs on the chosen folder and filters `categories` on the client, or a category watch polls `GET /me/messages` with a `categories` filter.
- **Teams self-chat is for work or school accounts only.** Microsoft documents delegated personal-account chat APIs as unsupported, so a personal connection never requests `Chat.Read`, and a personal account's Teams path is the personal data-export file only (PD-197 importer 5). The self-chat (`Chat.Read`, messages to yourself) is polled by `lastModifiedDateTime`, because the chat-message delta function is not available to delegated callers. Its chat ID, `48:notes`, rests on one unofficial 2022 answer, so reading it stays an owed live proof; finding the chat by its member list is the fallback.
- **Employer tenants.** Connecting one is a deliberate owner action that shows the employer-policy reminder, and its captures carry the source `work:<tenant>`.
  - Expect admin consent or a block for an unverified multi-tenant app, even for permissions marked as user-consentable. If the tenant needs admin consent and it is refused, the connector says so, and forward or copy stays the path.
  - So **each connection record carries its own `client_id` and authority** rather than one global Microsoft client. The authority is `common` for an "any organizational directory and personal Microsoft accounts" registration, or `consumers` or `organizations` when the account kind is known.
  - The delegated scopes are `User.Read`, `offline_access`, `Notes.Read`, `Mail.Read` and, for work accounts only, `Chat.Read`.

**IMAP.** `imapflow` polls one folder with an app password. Mail waits safely while the Hub is offline.

**Storage and audit.**

- Secrets add the purposes `savesphere.mail.google`, `savesphere.mail.microsoft` and `savesphere.mail.imap` to `HUB_SECRET_PURPOSES`. They are never backed up and need re-entry after a restore.
- The allowlist, the connections and every rejection are audited.

### PD-193 — Office-PC modes

The default stays the web portal with manual capture and forwarding: the bookmarklet, the capture page and forwarding to `save@` or to the Gmail label.

A per-device **Work device** setting (`device` scope) does three things:

- it labels the device's captures with the source `work`;
- it shows the employer-policy reminder before turning on watched folders, the mirror or a Graph connection;
- it records the mode in the device's state report.

Employer-tenant Graph (PD-192) is built and supported as a first-class channel. Its connection is still always the owner's explicit act, never automatic.

### PD-194 — Per-device watched folders in Electron main, with a catch-up scan

This resolves the as-built row "file watching runs in Electron main only while DUDE runs; the Agent does no file operations": watching stays in Electron main, and the Agent's role is unchanged.

**What is captured.** The Phase 29 `fs-watch-service` gains a **Capture to SaveSphere** mode per folder, with include and exclude globs and a per-file size limit (default 1 GiB).

- New and modified files become captures: `.md` files become notes and everything else becomes file items.
- A change to an already captured file becomes a **new version** of the same item, keyed by device and path: a forward edit for a note, a new `original` attachment for a file, with the earlier original kept.
- When a folder is added, its existing files are previewed and imported only if the owner opts in.

**Sources are read-only.** DUDE never moves, renames or deletes a source file.

**Catch-up.**

- A `watch_journal` in the replica (version 2) records path, size, mtime and SHA-256.
- Every start runs a reconcile scan, so changes made while DUDE was closed are captured.
- The desktop's start-at-login setting is offered when the first folder is added.

**Fixes and limits.** The missing sender checks on `dude:fswatch:add` and `update` are fixed here. Linux waits for Phase 39.

### PD-195 — The live two-way Markdown mirror: chosen notebooks, recoverable deletes, never an overwrite

**Engine.** The mirror engine runs in Electron main, reusing `fs-grants.ts`, `resolveInRoot` and `fs-mutation.ts`, and reads and writes SaveSphere through the replica, so it works offline.

**Granting.** Granting a folder and choosing notebooks (or all of them) is a **standing per-folder authorization**:

- a previewed two-step action with `ConsequenceClass` `filesystem-write`;
- a confirmation-boundary spec listed in `check-high-consequence-gate.mjs`;
- a journal;
- revocable at any time.

Changing the chosen notebooks re-confirms.

**Layout.**

- One `.md` file per item, named from a sanitized title plus a short ID suffix.
- Front matter holds `savesphere_id`, type, tags, notebooks and times.
- Notebooks are folders, and an item in several notebooks lives in its primary one.
- Attachments go in `_attachments/`. Images are links, `[image: name]`, that point at the attachment (the editor has no image node, PD-182).
- Bookmarks carry their URL in the front matter.
- The vault is never mirrored.

**Outgoing.** The renderer serializes the document to Markdown with the SS2 exporter's `noteToMarkdown`, and main writes atomically (temp file, then rename). Echoes are suppressed by the written file's hash. The mirror stores each note's raw front matter beside the document (the document has no front-matter field) and re-emits it on every write.

**Incoming.**

- A three-way `mergeText3` runs over the last written text, the current document's Markdown and the file.
- The renderer applies the result to the Y.Doc as a minimal forward edit that keeps block IDs. *Amended by spike, 2026-12-07:* the spike proved it. `applyMarkdownEdit` (a block-level LCS plus a text diff) changed one paragraph in a 500-block note with a 76-byte update, kept all 500 IDs and `Y.XmlElement`s, and passed a 280-mutation fuzz. A move is delete plus insert: the ID is kept, and a concurrent edit to the moved block's old element is lost, which is accepted for external-editor round trips.
- The spike's `applyMarkdownEdit` and `markdownToDoc` prototypes (`docs/delivery/spikes/ss3/hub/md-apply.ts` and `md-doc.ts`) are the starting point for Milestones 894 and 920. The Markdown parser is `markdown-it` 15.0.3 (already in the repo; `html: false`, with a wikilink rule and a `$$` rule) and the CRDT is `yjs` 13.6.33.
- A trailing ` ^id` is read only from the Hub's own mirror files (and the DUDE-format import), never from the clipboard, the clipper or third-party Markdown, because ordinary text that ends in ` ^word` would be consumed as a block ID.
- Front-matter changes become metadata operations.
- A new `.md` file becomes a new item.

**Deletes and conflicts.**

- A file deleted on disk moves its item to the SaveSphere trash.
- An item trashed in SaveSphere sends its file to the **Windows Recycle Bin**.
- Nothing is ever hard-deleted, and the mirror never touches anything outside its folder.
- An unmergeable change writes `<name> (conflict <device> <time>).md` and never overwrites. Before `mergeText3` runs, the engine compares the block keys of the last written text, the document and the file: a block changed on both sides is unmergeable, because `mergeText3` fuses overlapping edits (it keeps both replacements side by side) instead of conflicting. Edits to different blocks, or to far-apart words in one block, merge cleanly.

**Known exporter defects (work items for Milestones 919 and 920).** The spike found these in `noteToMarkdown`; each is fixed, or accepted and recorded in the as-built summary:

- Nested task items indent their children by 6 spaces instead of 2, so a list nested under a task item (and a second paragraph in a task item) does not round-trip.
- Table column alignment and image titles are dropped; two adjacent bullet lists merge into one on re-import; a mixed list of tasks and plain items re-imports as a plain list with `[ ]` text; soft breaks become spaces.

### PD-196 — External-editor round-trip on Windows desktops; Android `ACTION_EDIT` moves out

**Desktop.** **Open in external editor** works as follows:

1. It writes a Markdown copy to a DUDE-owned temporary folder.
2. It opens the copy with `shell.openPath` in the default `.md` application.
3. It watches the copy. Each save comes back as a new version through the same same-block check, `mergeText3` and forward-edit path as the mirror.
4. The session ends when the item is closed or after 24 hours idle, and the copy is then removed.

**Android.** The `ACTION_EDIT` half of PD-133 moves out of 32-SS3 by a dated PD-140 entry. The ROADMAP scopes the round-trip to Windows desktops, and Android lacks a FileProvider path today.

### PD-197 — The import framework: staged, previewed, committed in batches, idempotent, reported

**Steps.**

1. **Upload**, through resumable uploads or a desktop folder pick that uploads its files.
2. **Parse** in a memory-limited worker job (`import.parse`) into staging tables (0017).
3. **Preview**: counts, a sample, and warnings.
4. **Commit** in batches: at most 500 items per transaction, documents written in 64 KiB transactions with `applyDelta`. A text over the PD-204 size rule is not built as a note.
5. **Report.**

**Rules.**

- **Nothing before commit.** Staging is not searchable, not synced, not exported and not sent to AI.
- `import_sources` (source kind, source ID, item, content hash) makes a re-run idempotent: unchanged items are skipped, and changed ones become new versions.
- The original archive is kept as a blob on the `import_runs` row.
- Imports are resumable and cancellable.
- Archive limits: decompressed size, entry count and path depth are capped, and zip-slip and absolute paths are refused.

**Where imported items land** (owner decision): an **"Import: <source> <date>" collection** plus a source tag. They **skip the inbox**. One inbox entry, with reason `import-report`, links to the report.

**The screens** are on Hub web: Settings > SaveSphere > Import and export. They include the **DUDE-format export and import screens that 32-SS2 did not build**, over the existing routes.

**The ten importers:**

1. **Samsung Notes PDF.** A `file` item; its text layer is extracted with `pdfjs-dist`; pages without text are badged "awaiting text recognition" for 32-SS4.
2. **Evernote ENEX.** Streaming XML; ENML is sanitized into rich text; resources become attachments (images as `[image: name]` links, PD-182); tags are kept.
3. **OneNote through Graph,** personal and work or school accounts (`Notes.Read`, delegated only; app-only access is retired). Notebooks stay notebooks; sections and groups become collections; page HTML becomes rich text through the allowlist converter; resources become attachments (images as `[image: name]` links, PD-182); ink is a source attachment where Graph returns it (`includeinkML=true` is documented only by the community, so it is unconfirmed). **Throttle:** Graph allows 120 requests per minute and 400 per hour per app per user, and its 429 responses carry no `Retry-After`, so the importer paces itself and backs off with jitter; about 1,000 pages with two resources each take roughly 7.5 hours. It is resumable by design, and unfetched pages are reported. *Amended by spike, 2026-12-07.*
4. **WhatsApp chat export,** txt or zip. A conversation note per chat, with the locale's date format detected; links become bookmarks and media becomes attachments.
5. **Teams.** Work or school accounts: the self-chat history through Graph. Personal accounts: the personal data-export file only, because Graph has no Teams chat API for them (PD-192). Forwarded mail goes through the mail pipeline. *Amended by spike, 2026-12-07.*
6. **Instagram JSON archive.** Saved posts become bookmarks; the DM thread with the second account becomes a conversation note, and its reels become bookmarks.
7. **TikTok JSON archive.** Favorites and likes become bookmarks tagged by list; short links are resolved through a throttled fetcher job.
8. **mbox and eml.** Through the mail pipeline, with threads.
9. **Folders of files and Markdown.** Structure becomes collections; front matter goes into tags, title and `source_meta`; wikilinks and relative links become links; referenced files become attachments (images as `[image: name]` links, PD-182); names, paths, mtimes and hashes are kept.
10. **Browser bookmarks,** Netscape HTML. Folders become collections; bookmarks get background metadata fetches.

### PD-198 — The processing pipeline, the 32-SS3 part

This PD builds the pipeline from the architecture document without its AI and OCR processors:

- magic-byte type detection;
- text extraction for PDF text layers, HTML (readable), email, Markdown, plain text and code;
- derived artifacts with provenance, whose passages enter FTS, so captured attachments become searchable.

Untrusted parsers run only in the worker pool. OCR, handwriting recognition and transcription are 32-SS4. DOCX, EPUB and thumbnails wait for a dated need.

### PD-199 — New queue kinds, jobs, audit events and settings

**Queue kinds:**

- `capture.fetch-metadata`
- `capture.readable-text`
- `capture.archive-original`
- `capture.extract-text`
- `mail.parse`
- `import.parse`
- `import.commit`
- `import.graph-fetch`

**Jobs.** `HUB_JOB_IDS` grows from 16 by `savesphere-mail-poll` (Gmail, Graph mail and Teams, IMAP) and `savesphere-import-staging-sweep`.

**Audit events.** New closed `savesphere.*` events, each carrying identifiers and counts only and never content, URLs or addresses:

- `capture-received`, `capture-duplicate`, `capture-refused`
- `inbox-triaged`
- `fetch-blocked`
- `archive-completed`, `archive-refused`
- `mail-accepted`, `mail-rejected`
- `mail-connector-connected`, `mail-connector-disconnected`, `mail-connector-expired`
- `mail-allowlist-changed`
- `email-worker-deployed`
- `ingest-origin-changed`
- `import-staged`, `import-committed`, `import-cancelled`, `import-refused`

**Settings keys.** The sender allowlist, connector configuration, the extension-origin allowlist, the `yt-dlp`, JavaScript runtime and `ffmpeg` paths and the archive caps, and the fetcher toggles.

**Data scope.** Queued PWA and Android captures are `local-only`. Watched folders, mirror grants and the Work device setting are `device`. Everything on the Hub is `environment`.

### PD-200 — Security suites

The track gates and the exit gate run these suites:

- **Ingest-token suite:** scope isolation, old `ingest:ping` tokens, the cookie-less path, rate limits, the vault and step-up unreachable, extension-origin CORS only for allowlisted origins.
- **SSRF suite:** every address form, DNS rebinding, a redirect to a private address, ports, oversize and slow responses. The spike's 86-case matrix (`safe-fetch.matrix.test.ts`) is the starting fixture.
- **Mail suite:** allowlist, DKIM and SPF failures (including an `l=` signature with an unsigned tail), a spoofed `Authentication-Results` field, oversize and malformed MIME, the allowlist converter's XSS fixtures, attachment types.
- **Importer hostile-archive suite:** zip-slip, bombs, deep nesting, malformed XML and JSON.
- **The vault-leak suite,** extended with a case for every new channel.
- **Confirmation-boundary specs** for the mirror grant and its revocation.

Captured content is delimited data (PD-136) everywhere it is shown or later sent to AI.

### PD-201 — Closure: an automated gate, the owner's real-export runs and owed live passes

**Automated exit gate:**

- every channel captures offline and replays without duplicates: the web queue, the desktop Agent queue, the Android file queue and the WorkManager job, ingest, mail redelivery and the watched-folder catch-up;
- every importer passes its synthetic-fixture suite with preview, an idempotent re-run and a report;
- the mirror round-trips both ways under the Destructive-Action Contract;
- the SSRF, ingest-token, mail and hostile-archive suites pass;
- the vault-leak suite stays green;
- an audit of every 32-SS3 row of the as-built table passes.

**The owner's runs.** The owner can produce all ten real exports, so each importer's **real-data run** is part of acceptance: a guided step in `PHASE32SS3_ACCEPTANCE.md` whose report counts are recorded without content.

**Owed live passes** do not gate Phase 32-SS4, as for 31E to 32-SS2:

- the Android widget, tile and share target on a device;
- the WorkManager upload with the app closed;
- the Android real-phone passes (the Keystore on a TEE device, OEM battery managers, the first unlock after a reboot, public-CA mode through the worker, the JS bridge call, the widget count refresh, the API 29 tile path, a non-Pixel launcher);
- the Cloudflare deploy, the sender-retry check and a real `save@` delivery;
- Gmail and Graph against real accounts, including Graph on one personal and one work or school account;
- the mirror with Obsidian or VS Code on a real desktop.

### PD-202 — As-built constraint resolutions

| As-built constraint | Resolution |
|---|---|
| PD-053: nothing authenticated is stored in the browser | PD-187 amends it for the SaveSphere capture queue: its own database, encrypted, with warn-then-wipe at sign-out |
| The Android share target is in memory, capped at 2 MiB, never persisted | PD-186: a separate SaveSphere path with a file-based queue; the tool path keeps the rule |
| The Android manifest strip list and foreground-only sync (PD-096) | PD-186: the widget, the tile and one capture-only WorkManager job; the normal permissions `WAKE_LOCK` and `RECEIVE_BOOT_COMPLETED` are accepted; `FOREGROUND_SERVICE` and the WorkManager foreground-service component are stripped (no typed foreground-service permission is merged) |
| File watching only while DUDE runs; the Agent does no file operations | PD-194 and PD-195: accepted, with a catch-up scan and start at login; the Agent's role is unchanged |
| The Hub's 64 KiB JSON bodies | Captures carry at most 256 KiB of text in a scoped body limit (512 KiB); files go through resumable uploads; mail has its own 25 MiB raw route |
| The cross-site bearer guard on ingest (SS1 note) | PD-189: an exact extension-origin allowlist for ingest routes only; the bookmarklet needs no CORS |
| `items.type` is `note\|file` | PD-182: a table rebuild adds `bookmark` in all three stores |
| Mobile uploads are not wired | PD-184 and PD-186: device-principal uploads and the streaming binary transport |
| `data-scope-entities.json` accepts only existing sources | Each milestone adds its entities with its code (PD-199) |

### PD-203 — Inherited 32-SS2 gaps

32-SS3 closes one inherited gap: the export and import screens, inside the import UI of PD-197.

These stay open and are recorded again at Milestone 924:

- `FLAG_SECURE` on the Android vault screens;
- a desktop vault IPC;
- purge on the desktop;
- the bundle warning budget.

New web code (the inbox, the capture box, the import screens) loads lazily under `/savesphere` or behind `@defer`, so the initial bundle does not grow.

### PD-204 — Document size rule for captured and imported text

*Added by the Milestone 892 spike, 2026-12-07 ([Hub spike](spikes/ss3/hub/RESULTS.md)).* A 3.2 MB structured Markdown document (3,545 blocks, about 2% formatted words) encodes to 4,381,297 bytes of Yjs state, which is 104.5% of the PD-161 4 MiB state ceiling, while its largest single update was 52,510 bytes, under the 64 KiB transaction rule. Plain prose costs about 1.0 byte of state per source byte, very short blocks about 1.25, and each formatted run about 50 bytes (a link also carries its URL), so a source size does not predict the state size. The PD-161 ceilings are unchanged; this rule keeps a built note well under them.

**The rule.**

- **Text bodies are written with Yjs `applyDelta`**, one call per chunk. A per-run `insert` loop is quadratic: 37 s against 0.6 s for the 3.2 MB build, and a 3 MiB paragraph with 13% bold words had not finished after 280 s. A single block over 64 KiB is created as an empty shell and filled in budget-sized transactions (the prototype's `insertBlocksChunked`).
- A note whose Markdown source exceeds **2 MiB** (the cheap pre-filter; the spike's figure for plain prose is about 2.5 MiB) or whose **encoded state would exceed 3.5 MiB** is **not built as a note**. It is stored as a `file` item with the Markdown as the original and flagged "too large for a note" in the import or capture report.
- The deciding check is on the encoded bytes after the build. The 2 MiB source check only avoids building what would be refused.
- A capture envelope's text stays at 256 KiB or less (PD-184), so the rule applies to imports, mail bodies, readable-text snapshots and mirror files rather than to the capture form.

## Milestone map

Planned at Milestone 889 and amended at Milestone 892 by the spike results. Gates are marked ⟂ and run roughly every four commits. Work is executed in small chunks by fresh subagents, with gates batched by the orchestrator.

| Milestones | Work |
|---|---|
| 889 | Decisions and docs first. PD-181 to PD-203 (PD-204 was added at Milestone 892); the as-built table amended; amendments to PD-053, PD-096, PD-127, PD-131 to PD-133, PD-156 and PD-160; ROADMAP, DECISION_LOG, DELIVERY_HISTORY, CAPTURE_AND_IMPORT, and the stale architecture question removed |
| 890 | **Spike:** Android capture (`SEND_MULTIPLE` durable copy, widget, tile, WorkManager authentication with the app closed, streaming binary transport, the merged manifest permission list) (done 2026-12-07; see Spike results) |
| 891 | **Spike:** Hub link and document path (the safe-fetch SSRF matrix, Readability plus `linkedom` or `jsdom` in a worker, `yt-dlp` under the sandbox rules, `markdownToDoc`/`docToMarkdown` round-trip and a minimal-diff apply keeping block IDs) (done 2026-12-07; see Spike results) |
| 892 ⟂ | **Spike:** mail and Microsoft (Email Worker deploy and temporary-failure behaviour, `postal-mime` and DKIM in the worker, the Graph self-chat and OneNote on a personal and a work account), and the go/no-go record (done 2026-12-07; see Spike results) |
| **Track A** | |
| 893 | `savesphere.db` 0015 (items rebuild: `bookmark`, `inbox_at`, `inbox_reason`, `snoozed_until`, `source_meta`) and 0016 (`capture_receipts`, `capture_events`, `bookmarks`, `derived_artifacts`); backup classification; the PD-156 enum; contracts |
| 894 | `CaptureService`, the Hub-side `markdownToDoc` (from the spike's `md-doc.ts`, bulk text written with `applyDelta`) and the PD-204 size rule, dedupe and the URL normalizer, audit events |
| 895 | Capture routes (owner, device, ingest), the widened `UploadPrincipal` (real work: every upload route is owner-only today and a device token gets 403) and ingest uploads, ingest scopes and rates, api-client, parity, route gating |
| 896 ⟂ | Safe fetcher (the lifted guard extended with six IPv6 forms, a neutral error type and every checked address, socket pinned to the checked address), metadata and readable-text jobs (`linkedom` plus Readability, the pre-scan, a child process with a 256 MB heap limit and a wall-clock kill), derived artifacts into FTS |
| 897 | Archive original (`yt-dlp`, JS runtime and `ffmpeg` settings, job, toggle route, sandbox rules with `--no-plugin-dirs`, the byte watcher, exit code 101, a Linux process-group kill) |
| 898 | Inbox backend (list, filters, triage and bulk, snooze, Needs review folded); desktop replica version 2 and Android migration 3 (type rebuild, inbox fields, bookmarks, capture queue and watch journal on the desktop). **Pre-Track-A fix:** the Android app at HEAD aborts about 0.4 s after JS start on API 35 and 36 x86_64 emulators (a native crash in `libexpo-sqlite`); the spike's workaround is made and verified here, on the owner's real phone too, before any Android runtime work (see Deviations, Milestone 890) |
| 899 | Web: inbox UI, bookmark view, capture page, capture box and Home panels, palette command, drop zones, bookmarklet |
| 900 ⟂ | Web: Hub-only manifest and share target, the `hub-worker.js` POST handler, the encrypted capture queue, the PD-053 sign-out flow, the token-management and extension-origin screens |
| 901 | Desktop: quick-capture window, global hotkey, tray, the `GlobalDropRouter` SaveSphere target, the Agent capture queue with staged files and device uploads |
| 902 | Android: streaming binary transport (`putFileRange` and the file-range marker in `native.ts`), file queue, capture screen, SaveSphere share path (`SEND_MULTIPLE`), the `SaveSphereLaunchActivity` trampoline with `takeLaunchRequest()`, the `target.json` writer, pickers; the `apps/mobile/AGENTS.md` navigation-only amendment and the two-share-targets decision |
| 903 | Android: widget, Quick Settings tile, config plugin (strips `FOREGROUND_SERVICE` and `SystemForegroundService`), the privacy test update (exact allowlist, the real merged release manifest), the Kotlin `CoroutineWorker` capture job in `dude-hub` (PD-096 amendment); the real-phone pass is owed |
| 904 ⟂ | Track A suites: offline capture and duplicate-free replay per channel, the ingest-token and SSRF suites, an Android Maestro capture flow |
| **Track B** | |
| 905 | Mail pipeline: `postal-mime` in the worker (concurrency 1 to 2), threads as notes, the allowlist HTML-to-Markdown converter that replaces DOMPurify (the spikes' XSS fixtures are its tests), raw original, the sender allowlist, the `/ingest/mail` contract |
| 906 | Email Worker source, the deploy action, DKIM (`mailauth`, strict) and the Worker's verdict, throw-to-retry with the optional `ON_FAILURE=forward` mode; the mail suite; the live deploy and retry confirmation is owed |
| 907 | Gmail connector: incremental consent, secret purposes, label watch through the History API, the poll job, setup UI |
| 908 ⟂ | Microsoft Graph connector: personal and employer tenants, Outlook folder or category, Teams self-chat (work or school accounts only), policy reminder, the Work device setting; the Graph live checks are owed |
| 909 | IMAP connector (`imapflow`) |
| 910 | Watched folders: capture mode, sender-check fix, journal and catch-up scan, existing-files preview, globs and size limit, start at login |
| 911 ⟂ | Track B suites: every mail channel's redelivery without duplicates, watched-folder catch-up, the mail security suite |
| **Track C** | |
| 912 | Import framework: 0017 staging, `import_runs`, `import_sources`, parse and commit jobs, preview, commit and report routes, review collection, archive limits |
| 913 | Import and export UI on Hub web (including the SS2 DUDE-format screens), desktop folder import |
| 914 | Importers: Evernote ENEX, Netscape bookmarks, folders and Markdown (images as `[image: name]` links, PD-182) |
| 915 ⟂ | Importers: mbox and eml, WhatsApp |
| 916 | Importers: Instagram, TikTok (short-link resolution) |
| 917 | Importer: Samsung Notes PDF, plus the text-extraction processors (PD-198) |
| 918 | Importers: OneNote through Graph (self-paced to the 120 per minute and 400 per hour throttle, resumable), Teams (the Graph self-chat history for work or school accounts, the personal export otherwise); the Graph live checks are owed |
| 919 ⟂ | Mirror part 1: the standing folder grant (Destructive-Action Contract, confirmation-boundary spec, journal), layout, outgoing writes, the exporter fixes (nested task indent, adjacent-list separator, raw front matter re-emitted) |
| 920 | Mirror part 2: incoming changes through `applyMarkdownEdit` and `mergeText3` with the same-block conflict check, front matter, the ` ^id` rule, deletes to the trash and the Recycle Bin, conflict files, catch-up |
| 921 | External-editor round-trip (desktop) |
| 922 ⟂ | Track C suites: mirror round-trip both ways, idempotent re-run for every importer, hostile-archive suite |
| 923 | Exit suites: the vault-leak extension, the as-built constraint audit, the full offline-replay matrix |
| 924 ⟂ | As-built docs, the summary in this document, `PHASE32SS3_ACCEPTANCE.md` (with the owner's real-export runs and the owed passes), the final gate record |

## Planned structure

Recorded at Milestone 889 as the plan to build against. The as-built summary will confirm or correct each item.

**Routes.**

- Under `/api/v1/savesphere/`:
  - `captures`, with the owner or device credential;
  - the inbox (list, triage, bulk, snooze);
  - bookmarks (archive toggle, refetch);
  - mail settings and connectors (Gmail, Microsoft, IMAP, the sender allowlist, the Email Worker deploy);
  - imports (stage, preview, commit, cancel, report);
  - settings.
- Under `/api/v1/ingest/`: `captures`, `uploads/*` and `mail`, all token-only.
- Under `/api/v1/admin/`: the ingest-token scopes and the extension-origin allowlist.
- The OAuth callbacks for Gmail and Microsoft, on the anonymous allowlist in the Drive and OneDrive pattern.

Every route has TypeBox schemas, a typed `@dude/api-client` method with its parity entry, a route-gating entry and a closed audit event.

**Packages and code.**

- `@dude/savesphere`: `CaptureEnvelope`, the URL normalizer, the tracking-parameter list, dedupe keys, inbox reducers, the queue state machine.
- `@dude/savesphere-doc`: `markdownToDoc` and the minimal-diff apply (`applyMarkdownEdit`); the spike's `md-doc.ts` and `md-apply.ts` are the starting point.
- Hub: `apps/hub/src/net/safe-fetch/`, `apps/hub/src/savesphere/capture/`, `…/mail/`, `…/import/<source>/` and `…/processing/`.
- Mail: `workers/email-worker/` holds the Worker source; deployment is through the API, with no wrangler.
- Desktop: `apps/desktop/savesphere-capture/` (window, hotkey, drop), `…/savesphere-mirror/` and the external editor.
- Agent: `apps/device-agent/src/savesphere/` gains the capture queue.
- Android: `apps/mobile/modules/dude-savesphere-capture/` (Kotlin: share intake and queue, trampoline, widget, tile), `apps/mobile/modules/dude-hub/` (the streaming transport and the WorkManager uploader, which needs the module's `DeviceIdentity` and `PinnedHubTransport`) and `apps/mobile/src/savesphere/capture/`.
- Web: `apps/web/src/app/core/savesphere/capture/` and `shell/savesphere/inbox/` and `…/capture/`.

**New dependencies,** each justified against the dependency philosophy at its milestone (versions as observed by the spikes):

- `postal-mime` 4.2.1 for mail parsing;
- `mailauth` 8.2.0 for DKIM verification (imported as `mailauth/lib/dkim/verify`, behind a thin wrapper);
- `imapflow` for IMAP;
- `@mozilla/readability` 0.6.0 and `linkedom` 0.18.15 (no DOMPurify and no `jsdom`);
- `pdfjs-dist` on the Hub;
- a streaming XML parser for ENEX;
- a zip reader (`fflate` or similar);
- `androidx.work:work-runtime-ktx` 2.12.0 on Android, in `dude-hub`.

`markdown-it` 15.0.3 and `yjs` 13.6.33 are already in the repo and are not new.

Two normal Android permissions are added (`WAKE_LOCK`, `RECEIVE_BOOT_COMPLETED`, PD-186) and no runtime permission.

**Tests.**

- Vitest for the envelope, normalizer, dedupe, queue state machine, `markdownToDoc` round-trip and minimal-diff apply (the spike's 8-file corpus and 280-mutation fuzz are the fixtures), mail threading, every importer parser on fixtures, and `mergeText3` mirror cases.
- Hub specs for every route contract, plus the SSRF, ingest-token, mail and hostile-archive suites.
- Route gating, api-client parity and backup classification for 0015 to 0017.
- `test:high-consequence` boundary specs for the mirror grant and revoke.
- `e2e/hub` for the web queue offline and replay.
- Electron specs for the watcher catch-up and the mirror.
- Pure-node mobile tests (plus JVM tests of the worker's queue state, target-file parsing and session classification), `check:mobile` and the privacy test, plus Maestro capture flows (device runs owed).

## SS3 as-built summary

Filled in at Milestone 924 from the per-milestone entries and the code.

## Deviations and implementation notes

Per-milestone entries are added here as the milestones land, newest at the bottom, in the SS2 format.

### Milestone 889 — decisions and docs

Documentation only. No code, generated file or gate was touched. This milestone records PD-181 to PD-203 (PD-204 was added at Milestone 892) and amends the program documents where they would otherwise state something these decisions replace. Files amended:

- [`PHASE32SS_PLAN.md`](PHASE32SS_PLAN.md): the status line, dated amendment notes on PD-119, PD-126, PD-127 and PD-131 to PD-133, the dated PD-140 scope entry of 2026-12-07, the 32-SS3 phase-map row, the open-items list (OCR leaves 32-SS3), the 32-SS3 rows of the as-built constraints table (each now names its resolving decision and milestone) with three rows added (the cross-site bearer guard, `items.type`, mobile uploads), and a dated deviations note.
- [`PHASE32SS2_PLAN.md`](PHASE32SS2_PLAN.md): amendment notes on PD-053 (PD-187), PD-156 (PD-182), PD-160 (PD-183), PD-174 (PD-186) and PD-179 (PD-197).
- [`PHASE31I_PLAN.md`](PHASE31I_PLAN.md): an amendment note on PD-096 (PD-186).
- [`ROADMAP.md`](ROADMAP.md): the 32-SS3 section (planned, Milestones 889 to 924 in three tracks, the scope changes), the status-table row, the SaveSphere pointers and the 32-SS4 OCR line.
- [`DECISION_LOG.md`](../history/DECISION_LOG.md): amendment notes and index-row notes for PD-053, PD-096, PD-127, PD-131 to PD-133, PD-140, PD-156 and PD-160, and a Phase 32-SS3 decisions section listing PD-181 to PD-203.
- [`DELIVERY_HISTORY.md`](../history/DELIVERY_HISTORY.md): a Milestone 889 entry.
- [`CAPTURE_AND_IMPORT.md`](../savesphere/CAPTURE_AND_IMPORT.md): a "Decided in 32-SS3" section and every statement the decisions replace (the mail transport, the share path, the inbox, dedupe, the importer landing, the fetcher limits, "Archive original", the external editor).
- [`savesphere/README.md`](../savesphere/README.md), [`SAVESPHERE_ARCHITECTURE.md`](../savesphere/SAVESPHERE_ARCHITECTURE.md) and [`SAVESPHERE_PRODUCT_SPEC.md`](../savesphere/SAVESPHERE_PRODUCT_SPEC.md): status and phase-map pointers; the 32-SS3 planning questions marked resolved; the mirror host, the PWA capture queue, the external editor, the processing pipeline, the engine table (OCR moves to 32-SS4; DOCX, EPUB and thumbnails deferred), the inbox, the types and the duplicate behavior.
- [`DATA_SYNC_ARCHITECTURE.md`](../architecture/DATA_SYNC_ARCHITECTURE.md) and [`SECURITY_ARCHITECTURE.md`](../architecture/SECURITY_ARCHITECTURE.md): the mirror mapping pointer, the ingest scopes and extension origins, the mail checks and the fetcher limits.
- [`DUDE_PRD.md`](../DUDE_PRD.md) and the root `README.md`: the 32-SS3 status pointers.
- `apps/hub/AGENTS.md` (the extension-origin decision and the widened `UploadPrincipal`), `apps/web/src/app/core/offline/AGENTS.md` (the Hub worker may write the capture database from Milestone 900) and `apps/mobile/AGENTS.md` (the merged permission list from Milestone 903) carry a "from Milestone N" pointer where a sentence will be false once that milestone lands. The root `AGENTS.md` is unchanged.


### Milestone 890 — Android capture spike

A spike, not a build step: the prototype is throwaway evidence and is not part of the build. It is kept as three patches in `docs/delivery/spikes/ss3/android/` (`spike-a.patch`, the optional `spike-a-sqlite-workaround.patch` and `spike-b.patch`, applied in that order), with the results in [`RESULTS_A.md`](spikes/ss3/android/RESULTS_A.md) and [`RESULTS_B.md`](spikes/ss3/android/RESULTS_B.md). It ran on a `Pixel_8_Pro_API_35` emulator (running API 36) and a throwaway API 36 x86_64 emulator, against a **protocol-faithful fake Hub** (`fake-hub/fake-hub.mjs`) that mirrors the real hello, device-challenge, device-token and upload routes. The capture route (with its receipt semantics) and device-principal uploads are in the fake from the plan text; neither exists in the real Hub. **Result: go, with design (i), the native Kotlin worker.**

**Proven.**

- **Durable copy.** A text share, a 20 MiB file, a 5-file `SEND_MULTIPLE` and a 300 MiB file (1.38 s, about 217 MiB/s with SHA-256 and `fsync`, no memory growth) are copied into `savesphere-capture/<key>/` with SHA-256 equal to the source. The copy survives a force-stop right after, and a kill mid-copy leaves a `.partial` directory with no envelope that is never counted complete. From the share to the start of the capture route took 270 ms.
- **Widget and tile from a cold start.** The tile (`cmd statusbar click-tile`) and the widget (placed through the Pixel launcher) open the capture route from a dead process (tile: `Displayed MainActivity` after 857 ms). With the receiver `exported="false"` the widget still binds and updates. A force-stopped app has a dead widget by Android's design.
- **The trampoline.** After an OS kill that keeps the task in Recents, a widget `PendingIntent` to `MainActivity` showed the old route 3 of 3 times (the task replays its launch intent and drops the new link). Routing through `SaveSphereLaunchActivity` and pulling the link with `takeLaunchRequest()` made it 3 of 3 right for the widget, the tile and the share intake.
- **Merged release manifest** with `androidx.work:work-runtime-ktx` 2.12.0: it adds `WAKE_LOCK`, `RECEIVE_BOOT_COMPLETED` and `FOREGROUND_SERVICE` and **no typed foreground-service permission**. After the two strips the permission set and the six exported components are as PD-186 records. The release manifest has no debug or spike component.
- **Streaming transport.** 64 MiB in 8 chunks of 8 MiB through `putFileRange`: the Hub's SHA-256 equals the source and the native heap stays flat (29.9 to 29.8 MB). A wrong certificate and a wrong pin each fail closed with 0 HTTP requests. An expired token in the middle of an upload re-authenticates once and resends (`chunkPuts=10` for 8 chunks). Logcat holds no `ddt_`, `Bearer`, nonce, signature, host or pin. `native.ts` keeps refusing byte arrays and two vitest specs show that `uploadFileResumable` runs unchanged over the file-range marker.
- **The worker, 11 scenarios.** Hub down then up, the app killed with `kill -9`, a kill in the middle of a 64 MiB upload (the same session reused, only the missing chunks sent, one item), a lost receipt (replayed as `200 duplicate:true`, no chunk re-sent), airplane mode, a locked device with a PIN, deep Doze (deferred, then run), a reboot with the app never opened, a device refusal (stopped, queue kept), pin drift (stopped, queue kept, uploaded after the target was rewritten) and a share during a backoff (KEEP leaves it waiting up to 5 h, which changed the enqueue policy).
- **Headless JS** starts from a background component in a dead process (the bundle evaluated about 0.54 s after the host started) and is rejected for the reasons in PD-186.

**Defects found.**

- **The Android app at HEAD aborts about 0.4 s after JS start on API 35 and 36 x86_64 emulators** (`Scudo ERROR: invalid chunk state` in `libexpo-sqlite`, from `sqlite3_finalize` in `closeDatabase`), with or without the spike code. The spike isolated the cause to `openMobileDatabase().exclusive`: it uses `withExclusiveTransactionAsync`, whose second native connection closes outside `SerialGate` (the expo-sqlite 57.0.3 finalize family in `apps/mobile/AGENTS.md`). Running `BEGIN IMMEDIATE`, `COMMIT` and `ROLLBACK` on the single gated connection (`spike-a-sqlite-workaround.patch`) kept the app alive. **This is a production fix, made and verified at Milestone 898 before any Android runtime work, and verified on the owner's real phone too; it is unconfirmed on real hardware.**
- After an OS kill, the old launch intent replaces the new link for every `dude://` link and for the PD-091 tool share today. The trampoline (PD-186) fixes both.
- The plan assumed WorkManager adds a typed `dataSync` foreground permission; 2.12.0 adds none. The `apps/mobile/AGENTS.md` sentence that lists only `CAMERA`, `INTERNET`, `VIBRATE` and `ACCESS_NETWORK_STATE` was already incomplete: the merged manifest also holds the own-package `DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`, and an exact-set assertion must list it.
- Uploads are owner-only in the real Hub: all five upload routes use `requireOwner` and `UploadPrincipal` is `{ kind: 'owner' }` (PD-184, Milestone 895).
- The old `MainActivity` SEND filter and the new share activity both match `text/plain`, so the share sheet shows two targets.
- Unhandled signing or key failures end a run as `Result.failure()`, the blocking HTTP call is not cancelled when WorkManager stops the worker, the token was refreshed only after a 401, and each request built a new TLS client (about 0.5 s per call on a cold emulator process). These are the worker rules in PD-186.
- The reboot scenario could not isolate `RECEIVE_BOOT_COMPLETED`: the process was started by the tile bind. It is kept as needed.
- `adb shell am start` cannot grant a read permission for `EXTRA_STREAM`, so the share proofs used a debug-only sender (`ClipData` plus a read grant) that is not in any shipped manifest.

**Plan changes (Milestone 892).** PD-186 (the decided design, the trampoline, the target file, worker rules, binary transport, the permission list), PD-184 (uploads, receipts), PD-202 (the manifest row), the Milestone map rows 898, 902 and 903 and the Planned structure.

**Owed.** Real-phone passes: the Keystore on a TEE device, OEM battery managers and App Standby restriction (the bucket would not set on the emulator), the first unlock after a reboot, real network and TLS throughput, public-CA mode through the worker, the JS bridge call of `putFileRange` and the `privateFile()` rejections, the widget count refresh on screen, the API 29 image (JobScheduler and the pre-34 tile call), a non-Pixel launcher, a tile tap with a locked screen, and real third-party senders with the two-target share sheet. Against the real Hub after Milestone 895: device-principal uploads, the capture route and the `savesphere` category. Production work: the startup sweep of orphan `.partial` directories, JVM tests, the failed-capture UI and the app-open reconciliation. The consolidated list is in the Milestone 892 entry.

### Milestone 891 — Hub link and document spike

A spike, not a build step (throwaway evidence, not part of the build): the runnable prototype and the results are in `docs/delivery/spikes/ss3/hub/` ([`RESULTS.md`](spikes/ss3/hub/RESULTS.md)); nothing outside the folder was changed. It ran on Windows 11 with Node 24.21.0, with its own `package.json`, and imports the repo's own `endpoint-guard.ts`, `noteToMarkdown`, the real Tiptap extension set and `mergeText3` by relative path. **Result: go for the Hub track, after the plan changes below.**

**Proven.**

- **SSRF.** 86 of 86 matrix tests (every address form, DNS rebinding with a fake and a real socket, redirects, ports, schemes, userinfo, oversize, slow-drip, compression). The existing `classifyAddress` already classified 46 of 52 literals as non-public; 6to4, Teredo, site-local, SIIT, discard and local-use NAT64 passed as public and are closed in the prototype. The default 10 s timer fired at 10,007 ms. Real `example.com` answered in 270 ms.
- **Extraction.** `linkedom` installs at 7.1 MB against `jsdom`'s 22.7 MB, bundles to 0.9 MB against 10.7 MB (the `jsdom` bundle fails to load), and extracts a realistic 5 MiB page in 1.0 s (`jsdom` runs out of memory or hangs). Of 44 benchmark rows, 20 succeeded, 9 ran out of memory and 15 were CPU hangs that only the parent's wall-clock kill ended. The pre-scan takes 0.1 to 11 ms and refuses every failing row except three. `jsdom` needs an esbuild stub for `xhr-sync-worker.js` to bundle at all.
- **Sanitizing.** DOMPurify on `linkedom` returns its input unchanged (`isSupported` is undefined); a shim then died in `createNodeIterator`. The hand-written allowlist converter passes all 29 hostile vectors (67 of 67 tests), including the `data:image/svg+xml` image that DOMPurify itself lets through.
- **`yt-dlp`** 2026.12.06, verified against the published checksums: 16 of 16 tests. No config, plugin, cookie or environment leak; the process tree is killed on timeout and on the byte cap; 22 hostile hosts are refused before anything spawns and 5 hostile URL strings stay inert. Real YouTube downloads (629 KB, 25.3 MB) completed only with a JS runtime.
- **Markdown and Yjs.** 8 of 8 corpus files and a generated 3.2 MB document are fixpoints after one pass and pass `Node.check()` in the real editor schema; 98 updates with the largest at 52,510 bytes. `applyMarkdownEdit` passes the minimal-diff, move, concurrent-merge and 280-mutation fuzz cases.

**Defects found and plan changes.**

- A 3.2 MB structured document encodes to 4.38 MB (104.5% of the 4 MiB state ceiling): **PD-204**. The per-run `Y.Text.insert` loop is quadratic (37 s against 0.6 s with `applyDelta`).
- **PD-190:** DOMPurify and `jsdom` dropped for `linkedom`, the allowlist converter, the pre-scan, a 256 MB heap limit and a wall-clock kill; the guard gains the six IPv6 forms, a neutral error type and every checked address.
- **PD-191:** owner-set JS runtime and `ffmpeg` paths, `--no-plugin-dirs`, the byte watcher as the cap (`--max-filesize` does nothing for unknown-length streams), exit code 101 as success, a Linux process-group kill.
- **PD-195 and the exporter:** `noteToMarkdown` indents nested task children by 6 spaces instead of 2; table alignment, image titles and the separator between adjacent lists are lost; raw front matter must be stored and re-emitted; a trailing ` ^id` in ordinary text is consumed as a block ID unless read only from the Hub's own mirror files; overlapping same-block edits fuse in `mergeText3`, so the same-block change is detected first.
- The editor schema has no image node: images are attachment links for 32-SS3 (PD-182, with a PD-140 deferral to 32-SS4 or 32-SS5).
- The plan's name `docToMarkdown` for the exporter is wrong; the function is `noteToMarkdown` (corrected in PD-195).

**Owed.** A Linux and Docker run of the `yt-dlp` kill, the fetcher and the worker model (Windows only was tested); playlists, login-walled platforms, `ffmpeg` merges, disk-full handling and staging cleanup for `yt-dlp`; a live Tiptap view bound through `y-tiptap` to an importer-written document and the Electron main mirror writer (only the headless schema check ran). The benchmark fixtures are synthetic, so the pre-scan limits are calibrated on them only.

### Milestone 892 — mail and Microsoft spike, and the go/no-go

A spike, not a build step: the prototype, 87 tests and the results are in `docs/delivery/spikes/ss3/mail/` ([`RESULTS.md`](spikes/ss3/mail/RESULTS.md)); nothing outside the folder was changed and no credential was used. It ran on Windows 11 with Node 24.21.0 against synthetic messages, an injected DNS resolver and local fakes; no live Cloudflare, Microsoft or real-mail call was possible. **Go/no-go: GO for all three tracks** (the table is under [PD-181](#pd-181--sequencing-decisions-spikes-with-a-gono-go-then-three-gated-tracks)).

**Proven.**

- **`postal-mime` 4.2.1** in a `worker_threads` Worker with `resourceLimits` parses plain, multipart, inline-image, three legacy charsets, RFC 2047, nested `message/rfc822`, truncated and malformed messages, and a 25 MiB message (310 to 1,290 ms, 120 to 145 MB RSS). Four of five MIME bombs are rejected by the library's own limits in under 200 ms, and the fifth (2,000 nested `message/rfc822`) parses with depth 10 inlined. A CPU spin is killed by the parent timeout and heap exhaustion is contained. A 25 MiB parse succeeded under a 48 MB cap, so `resourceLimits` do not bound attachment bytes.
- **DKIM.** A 22-case suite signed with `mailauth`'s signer (RSA-2048, RSA-1024 and Ed25519, simple and relaxed) passes with the hand-rolled verifier and with `mailauth` 8.2.0 in strict mode; the two give identical verdicts on one conformance table. A 25 MiB signed message verifies in 139 to 179 ms. An `l=` signature with an unsigned tail is a plain `pass` in `mailauth` unless the caller checks `underSized`, which the wrapper turns into `policy`.
- **The Worker.** `cloudflare/email-worker.mjs` (83 lines, 10 tests with a stubbed `fetch` and message; not run on workerd), the REST deploy builders and a `--dry-run` that never prints a token (6 tests).
- **Graph client.** A typed client of about 210 lines passes 17 tests against a local fake: paging with a same-origin guard, `Retry-After`, capped backoff with jitter when it is absent, delta with resync on a 410, OneNote helpers.
- **Sanitizing.** The `jsdom` plus DOMPurify path passes 29 XSS fixtures, but `linkedom` cannot host DOMPurify. The Milestone 891 decision (one DOM, one allowlist converter) supersedes the mail spike's `jsdom` recommendation; its fixtures become the converter's tests at Milestone 905.

**Documented only.**

- Cloudflare: an error that propagates out of `email()` gives the sender a temporary 4xx and `setReject` a permanent 5xx; Cloudflare says to read only the first `Authentication-Results` field and check its authserv-id.
- Microsoft: Teams chat APIs are "Not supported" for delegated personal accounts; the work-account self-chat `48:notes` rests on one unofficial 2022 answer; OneNote is supported for both account types with `Notes.Read`; the OneNote throttle is 120 requests per minute and 400 per hour per app per user with no `Retry-After` on a 429; delta on mail is per folder and filters only on `receivedDateTime`; an unverified multi-tenant app is likely to meet admin consent or a block in an employer tenant.

**Plan changes (Milestone 892, all in place).** PD-192 (the Teams account rule, the retry rule and optional forward mode, the ingest contract, the authentication design, `mailauth`, `postal-mime` sizing, employer tenants, the Cloudflare token), PD-197 (OneNote pacing, the Teams importer, images as links), PD-182 (images), PD-190 (the converter replaces DOMPurify), PD-204 (new), the Milestone map, the Planned structure's dependency list and the status line.

**OWED-LIVE-PASS and BLOCKED-NEEDS-OWNER list (consolidated from all three spikes).** None of these blocks starting Track A. Each gates only the live confirmation named.

1. **Cloudflare (BLOCKED-NEEDS-OWNER; gates the live deploy confirmation at Milestone 906).**
   - The owner provides a domain on Cloudflare with Email Routing enabled once in the dashboard, the account ID and a short-lived API token scoped to one account and one zone (Account `Workers Scripts Write`; Zone `Email Routing Rules Write`, `Zone Read`, `Zone Settings Read`; the exact names to be confirmed, including any rules-read permission).
   - A 10-minute retry test with the spike's `ingest-stub.mjs` behind a tunnel and `smtp-probe.mjs`: a baseline mail is accepted (reply 250), then the tunnel is stopped (or the stub answers 503) and the probe must see a temporary 4xx, then recovery is accepted. A 5xx during the outage means the documentation is wrong for the account and `ON_FAILURE=forward` is used. Outbound port 25 is often blocked on a home network; use a VPS or send from Gmail and read the stub log.
   - To confirm at the same run: that `keep_bindings: ["secret_text"]` keeps the secret across re-uploads, that the secrets call works before the first version exists, and whether the Free plan's CPU limit (`EXCEEDED_CPU`) holds for a 25 MiB message.
2. **Microsoft (BLOCKED-NEEDS-OWNER; gates the Graph live checks at Milestones 908 and 918).** One personal and one work or school account.
   - **Tier 1** (about 5 minutes per account, no Azure registration): a Graph Explorer token with `User.Read`, `Notes.Read`, `Mail.Read` and `Chat.Read`, then `GRAPH_TOKEN=... node src/graph-live-check.mjs --label personal` (and `--label work`) from `docs/delivery/spikes/ss3/mail/`, with the token not saved to a file. On the work account send yourself a Teams message first. Expected: on the personal account the chat reads fail (documented).
   - **Tier 2** (about 10 more minutes): an Azure app registration with "Accounts in any organizational directory and personal Microsoft accounts", delegated `User.Read`, `offline_access`, `Notes.Read`, `Mail.Read` and `Chat.Read`. Try the public-client variant first; record the sign-in screens, whether the employer tenant shows "Need admin approval" or an "unverified" warning, and the refresh-token behaviour.
3. **Real phone (OWED-LIVE-PASS; gates the device pass at Milestone 903):** the Keystore on a TEE device, OEM battery managers (Samsung, Xiaomi) and App Standby restriction, the first unlock after a reboot, public-CA mode through the worker, the JS bridge call of `putFileRange`, the widget count refresh, the API 29 tile path, a non-Pixel launcher, a tile tap with a locked screen, and real third-party senders with the share sheet.
4. **Real mail (OWED-LIVE-PASS; Milestone 906 and the mail suite):** 5 to 10 real mails (Gmail with and without attachments, an Outlook.com mail, one forwarded through Cloudflare) to `save@`, confirming that DKIM verifies; synthetic messages prove only the algorithm.
5. **Against the real Hub (after Milestone 895):** the Android worker with device-principal uploads and the capture route.

**Not covered by the spikes and not owed to a specific milestone:** Linux and Docker runs of the `yt-dlp` kill, the fetcher and the worker model, and the other items in the Milestone 891 entry.

### Milestone 893 — `savesphere.db` 0015 and 0016, enum, capture types and contracts

- **Migration runner gained `foreignKeysOff`.** The `items` rebuild (PD-182) drops a table nine others reference, and the runner always ran migrations inside a transaction with foreign keys on, where `PRAGMA foreign_keys` is a no-op and the implicit `DELETE` of `DROP TABLE` would cascade into the children. `Migration.foreignKeysOff` (optional, `@dude/sqlite-store`) switches enforcement off before the transaction, runs `PRAGMA foreign_key_check` inside it and restores it. Milestone 898 (replica rebuilds) reuses it. Also: `derived_artifacts` is unique on (item, source SHA-256, processor, version), not (source, processor, version), so two items sharing a blob each keep an artifact; existing live `needs_review` items are backfilled into the inbox (reason `needs-review`, no feed row); `capture_receipts.item_id` has no foreign key so a receipt outlives a purged item; receipt outcomes are `created` and `seen-again` (a replay is `duplicate: true`, not an outcome); `SAVESPHERE_NOTES_ITEM_TYPES` (create and list filter) still excludes `bookmark` until Milestone 895 widens the routes.

### Milestone 894 — `CaptureService`, `markdownToDoc`, URL normalizer, dedupe, audit

- **Deviations.** `markdownToDoc` is the subpath `@dude/savesphere-doc/markdown-to-doc` (not in the package index, so editor and replica bundles do not pull in markdown-it). Block-ID suffixes default off. A capture never becomes a file item for size: the service falls back to a plain-text body (no blob store dependency); the PD-204 rule (2 MiB source, 3.5 MiB encoded state) lives in `buildNoteFromMarkdown` for imports and mail. Item type: a URL (or a text that is only a URL) makes a bookmark, one file with no text or remark makes a file item, anything else a note with attachments. Only bookmarks (normalized URL) and single files (blob sha256) are deduped against live originals; trashed originals never match; a repeated file's upload is not adopted. Replays answer from the receipt without revalidating. `ItemsService` gained `createCaptured` and `returnToInbox` (`create` is unchanged); `DocStore` gained `importUpdates`, `flushEvents`, `limits` and accepts `bookmark` in `requireNote`; `AuditSpec` carries an optional outcome. Audit adds `savesphere.capture-received|capture-duplicate|capture-refused` (channel, reason and counts only).
- **Left for later.** Search, history and the conflict-copy hook still assume note|file; conflict copies do not yet enter the inbox as `needs-review`; purge does not yet release `bookmark` and `derived-artifact` blob refs (Milestone 896 before any deleting purge); `ItemView` has no inbox fields; routes, `UploadPrincipal` widening and api-client parity are Milestone 895; receipt replay is global, not principal-scoped; Milestone 896 should dedupe on the final URL after short-link resolution.

### Milestone 895 — capture routes, the widened upload principal, ingest scopes and rates, extension origins

- **Deviations and decisions.** (1) Receipts are scoped without a schema change: an ingest token passes `receiptScope: 'ingest:<tokenId>'` and its receipts and events are stored under the SHA-256 of `scope:key`, so another credential's key is a fresh key and no receipt reveals another principal's item (the owner session and a device share the plain namespace, so a retry may move between them); the answer still echoes the caller's own key. (2) The public routes refuse the server-side channels (`mail-forward`, `gmail`, `graph-mail`, `teams`, `imap`) because their keys derive from a guessable `channel:sourceId`, and an ingest token may capture as `ingest` only (400 `invalid`). (3) `SAVESPHERE_NOTES_ITEM_TYPES` now includes `bookmark` (list and collection filters); search keeps its own `SAVESPHERE_SEARCH_ITEM_TYPES` (`note`, `file`) until Milestone 905. (4) The inbox fields are on `ItemView` and are OPTIONAL on `SaveSphereItem` (the Hub always sends them) so replicas and clients that build items do not break; `sourceMeta` stays off the item view (it is content). (5) `INGEST_SCOPES` gains `ingest:capture` and `ingest:upload` only; `ingest:mail` arrives with the mail route. The upload bucket is `INGEST_UPLOAD_POLICY` (600 per minute, burst 120) per token, every upload-family request counted. (6) The allowlist PUT needs step-up and replaces the list (at most 25 exact `chrome-extension://` or `moz-extension://` origins); the request guard lifts the cross-site bearer refusal only for a CORS request with a `dit_` bearer under `/api/v1/ingest/` from a listed origin. (7) A device without the category is audited as `savesphere.capture-refused` (reason `category-disabled`, hourly per device and surface). (8) `HubClient` gains `saveSphereCapture`, `ingestCapture`, the five `ingest*Upload*` methods, `getIngestOrigins` and `setIngestOrigins`, and `ingestUploads(client)` adapts them to `uploadFileResumable`.

### Milestone 896 — safe fetcher and link metadata job (part A)

- **Deviations and decisions.** (1) The guard is lifted into `net/safe-fetch/address.ts`; `endpoint-guard.ts` re-exports `classifyAddress`, and the six IPv6 forms (and the rest of `64:ff9b:1::/48`) are `forbidden` for the S3 guard too, not only the fetcher. The fetcher has no relaxation switch: `safe-fetch.ts` is the production binding and `safe-fetch.testing.ts` the spec factory (`createTestSafeFetch`); `index.ts` does not export `createFetcher`. It returns the whole capped body as a `Buffer` (at most 5 MiB), not a stream, with the final URL, content type, status (a 4xx or 5xx is returned with an empty body, not thrown) and every checked address per hop (`hops`); an `accept(contentType)` filter refuses before the body is read (new reason `content-type`). (2) Audit `savesphere.fetch-blocked` carries the reason, hop and the host NAME (PD-190), never the URL; a literal IP host is recorded only as `literal: true`, because PD-199 forbids addresses in audit rows. Only guard refusals are audited (not DNS, timeout or network failures). (3) Only `capture.fetch-metadata` is a queue kind so far (`capture.readable-text` is part B); a scheduled 15-minute sweep (empty payload) queues bookmarks still `pending` (lost enqueue, restored Hub) or marks them `skipped` (`disabled`) when the switch is off. The setting is `capture.link-fetch` `{ metadata }` with `GET|PUT /api/v1/savesphere/settings/link-fetch`, and `POST /api/v1/savesphere/bookmarks/:id/refetch` (owner only; audited as `savesphere.item-updated`) runs even when the switch is off. (4) PD-185 on the final URL: only a bookmark on a known short-link host is folded, since any redirect can land on a login or consent page. The new item (created before the link was known) goes to the trash, the original gets the `seen-again` event, the inbox bump and `capture-duplicate` (via `final-url`), and the capture's receipt now answers with the original; any text of the new capture stays in the trashed item and is not appended. Without a match the bookmark's `normalized_url` becomes the final URL's. (5) Icons and images are stored only when their magic number is PNG, JPEG, GIF, WebP, ICO or AVIF (SVG is refused whatever the server says). (6) Purge now releases `bookmark` (owner id = item id) and `derived-artifact` (owner id = artifact id) blob references and counts those blobs in the plan.

### Milestone 896 (part B) - readable-text snapshot job

- **Deviations and decisions.** (1) `linkedom` and `@mozilla/readability` are Hub-only dependencies at the spike versions; the DOM, Readability and the allowlist converter run only in a child worker, loaded lazily. (2) Readability's `maxElemsToParse` is a no-op on linkedom (`getElementsByTagName('*')` is empty), so the extractor does its own element-count check after the Hub-side pre-scan. (3) Extraction is worker kind `capture.extract-readable` in the existing worker pool (not a queue kind); the queue kind is `capture.readable-text`, enqueued by the metadata job after a successful HTML fetch. (4) The job refetches the page through the safe fetcher instead of reusing the metadata job's bytes. (5) Derived passages are stored in `doc_blocks` at ordinals >= 1,000,000,000 with kind `snapshot` (the materializer only touches lower ordinals), so no new FTS migration; search now includes `bookmark` (contract enum and the capture-routes spec changed). (6) PD-204 is applied as a 2 MiB truncation with a marker and `truncated: true` front matter. (7) An item keeps one ok artifact plus one failed row; a failed new page keeps the old snapshot. (8) Links are resolved against the page URL; only http, https and mailto survive. (9) `fetch-audit.ts` is shared by both jobs, and no new audit events were added beyond `fetch-blocked`.

### Milestone 897 - archive original (`yt-dlp`)

- **Deviations and decisions.** (1) Migration 0017 adds `bookmarks.archive_error` (a closed code, like `fetch_error`) and `SaveSphereBookmark` gains `archiveError`: the plan's item states ("needs yt-dlp", "needs a JavaScript runtime", "not available without signing in") need somewhere to live. The states stay the migration's `none|pending|done|failed|refused` (`pending` covers queued and running); `needs-*`, `disabled`, `host-not-allowed` and `address` are `refused`, the rest are `failed`. (2) The settings are `capture.archive` (`enabled` default off, the three absolute paths, `maxBytes` 2 GiB default and 16 MiB to 50 GiB, `timeoutSeconds` 30 minutes default and 1 minute to 2 hours) at `GET|PUT /api/v1/savesphere/settings/archive`; the PUT needs owner AND step-up because it chooses the executables the Hub starts, checks each path (absolute, local, no `..`, an existing file, runtime named `deno|node|bun|quickjs`, `ffmpeg` named `ffmpeg`) and runs `yt-dlp --version` once (only `YYYY.MM.DD` is accepted). `POST /api/v1/savesphere/bookmarks/:id/archive` queues the job or records a refusal at once (200 with `refused`). (3) Destructive-Action Contract assessment: this is not a contract tool (it writes only its staging directory and the content-addressed blob store, changes and deletes nothing that exists, and spawns an owner-chosen process), so it has no `ConsequenceClass` and no preview/confirm pair; the boundary is enforced by owner-only, step-up on the executable paths, a run only from the explicit per-item request (specs assert capture, refetch and the sweep never queue one), the closed host list, the caps and the sandbox. (4) The platforms that need a JS runtime are YouTube only (`youtube.com`, `youtu.be`), refused before spawning without one. A port in the URL is refused too (the spike allowed it). (5) The entry-host check resolves the name and requires every address to be public (`isPublicAddress`); `yt-dlp` resolves again itself, so it is defence in depth, not a pin. (6) Archives run one at a time: a second job re-queues itself 30 seconds later under its own key (`...:wait<n>`, at most four hours) instead of holding a queue slot. (7) Audit adds `savesphere.archive-completed` (item id, size) and `savesphere.archive-refused` (item id, closed reason); failures are only in the item's state. An `address` refusal also audits `fetch-blocked` (host name only). (8) `AttachmentsService.addStoredBlob` attaches a blob a Hub job stored itself as `original` (bookmarks only). The Linux process-group kill (`detached`, `process.kill(-pid)`) is covered at the unit level and by a real-grandchild spec that runs only off Windows; it has not run on Linux yet. The fake `yt-dlp` of the specs models the config and plugin lookups; the real-binary evidence stays in the spike. (9) `dist/hub/dude-hub.cjs` must be rebuilt (`npm run hub:compile`, run by `pretest:hub`) before `queue-run.spec.ts` passes: it starts the bundle on a database at schema 17.

### Milestone 898 - inbox backend and the replica wire shape (part A)

- **Deviations and decisions.** (1) Migration 0018 adds no table or CHECK (`change_feed.entity_kind` has none): it backfills one `bookmark` feed row per existing bookmark, puts trashed `deleted_edit` + `needs_review` items into the inbox (reason `needs-review`) and adds `idx_items_inbox_all`; `minReaderVersion` 18, so an older Hub refuses the database. (2) Bookmark row changes use their own feed kind instead of bumping the item revision (a fetch or archive state change would otherwise add `item_revisions` and stale every merge); `feedBookmark` runs after every `bookmarks` write in the capture, link-fetch and archive services. (3) The inbox list is `inbox_at IS NOT NULL AND (trashed_at IS NULL OR deleted_edit = 1)`, newest `inbox_at` first with a keyset cursor; snoozed items are hidden by default (`snoozed=hide|show|only`) and snooze expiry is lazy (the row is never rewritten on expiry; `count.nextWakeAt` is the earliest pending wake). (4) Triage is one `commit` per item (a bulk request of 1 to 200 ids applies each independently and answers per-item `applied|unchanged|failed`; whole-request problems such as a missing collection, no tags or a past/over-366-day snooze are a 400 before any change); a trashed `deleted_edit` item is restored first for file, tag and archive, every leaving action also clears `needs_review` and `deleted_edit`, and `return` on an item already in the inbox only ends its snooze. `setInbox` bumps the revision and appends an item feed row but writes no per-item audit row; one `savesphere.inbox-triaged` event carries counts only. (5) Conflict copies and trashed items edited by a replica enter as `needs-review`; `setTrashed(true)` clears the inbox fields; adding to a collection or a tag, or archiving, leaves the inbox (`changeItemSets` appends an item feed row when it does). (6) Routes: `GET /inbox`, `GET /inbox/count`, `POST /inbox/items/:id/triage`, `POST /inbox/triage`, `POST /inbox/snooze` (`until: null` unsnoozes), owner-only, `Cache-Control: no-store`; api-client `saveSphereInboxList|Count|TriageItem|Triage|Snooze`. (7) Not done: the SS2 import service still inserts `needs_review` items without an inbox entry (Milestone 912), and `apps/web` `AUDIT_EVENT_LABELS` has no label for `savesphere.inbox-triaged`. **Replica wire shape (every addition, all optional or additive):** (a) feed `entityKind` `bookmark`: `entityId` is the ITEM id, `revision` is the item's current revision, upsert only, no tombstone; (b) `POST /replica/entities` ref kind `bookmark` (ids are item ids) answers `bookmarks: SaveSphereBookmark[]` (`url`, `normalizedUrl`, `finalUrl`, `siteName`, `description`, `iconSha256`, `imageSha256`, `fetchState`, `archiveState` plus the existing fetch/archive error and time fields), present ONLY when a bookmark ref was sent; ids that are not bookmarks go to `missing`; (c) replica entity kinds include `bookmark` and the item type `bookmark` is valid in replica item types; (d) `item.update` patch gains `inboxAt: string|null`, `inboxReason: 'capture'|'duplicate'|'needs-review'|'import-report'|null`, `snoozedUntil: string|null` (ISO instants, canonicalized): `inboxAt` as a date needs a reason; `inboxAt: null` carries no reason and no snooze; a reason without `inboxAt` is invalid; last-writer-wins by the op's `at` against the stored `inbox_at` (an edit made before the item re-entered the inbox does not touch it; an entry is only applied if newer than the current one); trashed rows are skipped; (e) implicit leave: an `item.update` that adds a tag or collection or sets `archived` false to true clears the inbox state in the same revision; (f) preview `counts.bookmarks` (optional) and `items` now counts notes + files + bookmarks; (g) `SaveSphereItem` inbox fields `inboxAt`, `inboxReason`, `snoozedUntil` (already optional on the wire). Compatibility: the new `bookmark` feed `entityKind` enum value and `counts.bookmarks` are strict-schema additions, so an older replica client can reject a feed page or preview from this Hub; Hub and replica clients ship together. `dist/hub/dude-hub.cjs` is stale at schema 17; run `npm run hub:compile` (done by `pretest:hub`) before `queue-run.spec.ts`.
- **Part C (Android replica migration 3 and the sqlite crash fix).** (1) `openMobileDatabase().exclusive` is now `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` on the single gated connection (`apps/mobile/src/storage/gated-database.ts`; `expo-sql.ts` only opens the database), never `withExclusiveTransactionAsync`; the spike's patch plus rollback on a throw or a failed COMMIT, recovery when ROLLBACK itself fails, and a transaction handle that rejects after its transaction. Proven only against a Node SQLite stand-in; **device verification is OWED** (app alive more than 10 s after JS start on API 35 and 36 x86_64, then the owner's phone): an emulator was attached but no Android build was made, so the fix has not run on one. (2) Migration 3 (`MOBILE_SCHEMA_VERSION` 3) rebuilds `items` (type CHECK adds `bookmark`; `inbox_at`, `inbox_reason`, `snoozed_until`, the Hub's reason CHECK; `rid` kept so `items_fts` stays valid; indexes and triggers recreated) and adds `bookmarks` (keyed by item id, no CHECK on the state columns). It needs no `foreignKeysOff`: the mobile runner is its own (not `@dude/sqlite-store`) and no replica table has a foreign key. It backfills `needs-review` inbox entries for live or deleted-edit flagged items like the Hub. (3) The feed applier handles the `bookmark` kind (refs, `bookmarks` in entities, row dropped if the item is not held, removed with the item), stores the inbox fields from item rows (a local pending edit keeps its optimistic values), and `editItem` accepts the inbox patch fields with the wire rules (offline leave, re-enter with a reason, snooze, implicit leave on tag, collection or archive, ignored in the trash, refused on a note not yet on the Hub). Not done here: bookmark bodies (docs and the editor stay `note`-only), icon and image blob fetches, an inbox list query, any UI or Kotlin.
- **Part B (desktop replica version 2, capture queue, watch journal).** (1) `savesphere-replica.db` migration 2 (`replica-inbox-bookmarks`, `minReaderVersion` 2) rebuilds `items` (type CHECK adds `bookmark`; `inbox_at`, `inbox_reason` with the Hub's reason CHECK, `snoozed_until`; `rid` kept so `items_fts` stays valid; indexes and the three title triggers recreated; the index is rebuilt) and adds `bookmarks` (keyed by item id, no CHECK on the state columns, no foreign keys). It does NOT use `Migration.foreignKeysOff`: no replica table declares a foreign key. It backfills the Hub's `needs-review` inbox entry for live flagged items. (2) The applier handles the `bookmark` feed kind (refs, `entities.bookmarks`, a row for an item the replica does not hold or that is not a bookmark is dropped, the row goes with the item) and stores the inbox fields (a local unconfirmed edit keeps its optimistic values; the Hub's become the base). `editItem` accepts the inbox patch fields with the Hub's rules (last-writer-wins by the edit time, implicit leave on tag, collection or archive, trashing clears the inbox, trashed items skipped); an inbox edit is always its own `item.update`, never folded into an older operation. `base_json` gained a local-only `inbox` copy (stripped from the wire `base`) so a refused edit reverts the inbox. Bookmark items now carry a document like notes (the Hub's doc store allows it). `getBookmark` reads the URL fields; the replica has no inbox list query, no icon or image blob fetch and no bookmark create yet. (3) Shared package change (additive): `SaveSphereLocalItem.type` and the list/search `type` filter (and its parser) accept `bookmark`; `SaveSphereLocalItem` gains optional `inboxAt`, `inboxReason`, `snoozedUntil`. (4) Device store migration 0007 (`capture-queue`, `minReaderVersion` 1): `capture_queue`, `capture_queue_files` and `watch_journal` live in `dude-device.db`, not the replica, so a capture survives the replica being disabled or wiped. `local-only`, unencrypted (only `secret_values` is), wiped by Clear data and Reset this device (added to `DATA_TABLES`, so the preview counts them), never in diagnostics. Repository: `store/repos/capture-queue.repo.ts` (enqueue idempotent on the key, `markState` with the PD-164 machine, `recordAttemptFailure` with the backoff 5 s, 30 s, 2 min, 10 min, 1 h, 6 h repeating and 20 attempts, `retryFailed`, `listPending`, `purgeCompleted` after 7 days returning the staged paths for the runner to delete, watch journal upsert and read). No network, timer or file access. (5) Not done: the journal does not capture file bytes; a cloned store keeps its queue (staged paths will not exist on the clone); `scripts/data-scope-inventory.mjs` classifies the new device-store and replica tables, but `data-scope-inventory.json` was not regenerated because the script stops on the Android `items_new` table (classify it in `mobileTables`, then run it).

### Milestone 899 - Web inbox and bookmark view (part A)

- **Deviations and decisions.** (1) The Hub had no read for a bookmark's snapshot or images, so this part added `GET /api/v1/savesphere/bookmarks/:id` (`SaveSphereBookmarkView`, `no-store`, a trashed or non-bookmark item is 404; api-client `saveSphereGetBookmark`) and let the blob route serve a live bookmark's icon and preview image, only as the raster type its magic number says. (2) `capabilities.inbox` is true only on the Hub-web adapter: the inbox and the bookmark panel are Hub-live (an unreachable Hub is an error with Retry), so the desktop and Android replicas have no inbox view yet and the bookmark panel shows one "needs the Hub" line there. (3) The desktop document transport now accepts type `bookmark` as well as `note`, so the editor works on a bookmark. (4) "Waiting to upload" reads the `CAPTURE_QUEUE_VIEW` token, empty by default; the capture-page part supplies the real queue and its Retry and Discard.
- **Part B (web capture surfaces).** (1) The port gained `capture(envelope)` (Hub-web: `saveSphereCapture` with the owner session; desktop `needsHub`, unavailable rejects); the `CaptureSubmitter` interface (`submit(draft, files) -> receipt`) and its default `PortCaptureSubmitter` (files uploaded one at a time through `uploadFile` = `uploadFileResumable`, then the envelope, UUIDv7 key kept across retries, finished uploads and open sessions reused, offline rejects at once with a fixed sentence) sit behind the `CAPTURE_SUBMITTER` token for the Milestone 900 queue to override; the queue itself, and so `locally saved`, is NOT here (a web capture is `pending upload`, then `saved to Hub` or `failed`, and the content stays in the form for Retry). (2) `/savesphere/capture` is registered in `app.routes.ts` before `savesphere/:itemId` with the inbox guards (Hub web only); a popup (`?popup=1` or `window.opener`) gets a compact page and closes itself 1.5 s after a success only. The Hub's shell chrome (sidebar) still renders in the popup: there is no chrome-less shell mode and adding one is a shell edit, so it is only the page body that is compact. A signed-out popup follows the existing session guard. (3) The capture box is placed in the list and inbox headers (SaveSphere has no shared header component) and as a `savesphere-capture` Home panel; a `savesphere-inbox` panel (count and latest items, `SaveSphereHomeInboxStore`) was added too; both come in through their own `*.panel-manifest.ts` (picker only, `deferUntilVisible`, `showWhen` inbox capability) and `generate-panel-registry.mjs`, with no Home or shell edit. Key rule (no existing quick input defined one): Enter saves, Shift, Ctrl or Cmd + Enter adds a line, IME composition is ignored. (4) Palette: `savesphere:capture` "Capture to SaveSphere..." (only where `capabilities.inbox`) opens the capture page, whose text box takes the focus. (5) Drop zone: `app-savesphere-drop-zone` is mounted on the list and inbox pages (a global shell overlay would be a `ShellLayout` edit); a drop is captured at once on the `drop` channel, one capture per file, per link (max 20) or one note for text, folders are skipped and said so, and the result is one polite live-region line. (6) The bookmarklet (`savesphere-capture-bookmarklet.ts`) is shown on the capture page (not in Settings) as a draggable link and a Copy button built from `location.origin`: no token, no CORS, `noopener,noreferrer`, selection capped so the address stays under about 11 KB, a long address falls back to origin plus path; the link is rendered with one `bypassSecurityTrustUrl` on that generated string only. Token management and the share target remain Milestone 900.

### Milestone 900 (part A) - PWA share target, worker POST handler and encrypted capture queue

- **Deviations and decisions.** (1) The worker encrypts itself, so there is no staging area and no re-encryption by the page: the per-browser non-extractable AES-GCM key is a `CryptoKey` in the same IndexedDB (PD-187), which a worker can read and structured-clone like a page, and both create it in a transaction that re-checks. `hub-share-target.js` (a second classic script `importScripts`'d by `hub-worker.js`, in `NO_CACHE_NAMES`) writes a normal sealed queue record with no owner; the page claims unclaimed records for the signed-in owner. (2) The redirect is `/savesphere/capture?shared=<key>` as PD-187 says (`?share-error=<code>` from a closed set when nothing could be kept, never anything the sender wrote); the page words both with fixed sentences. (3) PD-187 gave no caps: text 256 KiB (refused, not cut), 50 files, 100 MiB per file and in total (the worker refuses an oversize `Content-Length` without reading the body); a page capture over 100 MiB is sent directly while online and refused offline. (4) The Hub manifest is generated into `apps/hub/web-static/manifest.hub.webmanifest` (not `apps/web/public`), so only the Hub build ships it, with the Pages manifest unchanged. (5) `CaptureSubmitter.submit` now answers `CaptureReceipt | CaptureQueued`; a queued capture is `locally saved` with no item to open, so `CaptureReceiptView.link` and `itemId` may be null and the box and page templates were changed to match. (6) The queue state machine and backoff live in `@dude/savesphere/capture-queue` (the desktop repository keeps its own equal copy; it can adopt this one). (7) The queue providers are spread into `app.config.ts` only when `BUILD_HOST === 'hub'` (`SAVESPHERE_CAPTURE_QUEUE_PROVIDERS`), with an app initializer so the queue drains at start-up. (8) `fake-indexeddb` was added to `apps/hub` devDependencies (already installed at the root) for the worker spec. Limitation: with no service worker controlling the page yet, a share POST reaches the Hub, which answers it like any unknown POST.

### Milestone 900 (part B) - Sign-out flow, capture tokens and extension origins

- **Deviations and decisions.** (1) The plan says Settings > SaveSphere > Capture tokens "gets" a screen, but no ingest-token UI existed in the web app (SS1 shipped the routes and client only), so this part built it: optional `HubAdminPort` methods `listIngestTokens|createIngestToken|revokeIngestTokenPreview|revokeIngestToken|getIngestOrigins|setIngestOrigins` (Hub-web adapter only, step-up through the existing `viaClient`), a hand-listed core Settings section `savesphere` (Hub web, owner-gated) with a token panel (create with `ingest:capture` and/or `ingest:upload`, scope chips, show-once secret, "Replace..." as rotation = a pre-filled create then a normal revoke, revoke preview then confirm; boundary spec in `test:high-consequence`) and an extension-origin panel (draft list, exact `chrome-extension://`/`moz-extension://` validation, max 25, Save replaces the list with step-up). Examples (curl, PowerShell, Tasker note, bookmarklet note) carry only a placeholder. (2) Sign-out follows the brief's three choices, not PD-187's "Upload now": Export as a file, Cancel and Sign out and delete (the confirm: consent checkbox, not initially focused). The warning runs inside `HubWebSignOut.request` BEFORE the Hub request (callers handle `HubSignOutCancelled`); the queue is wiped in `completeSignOut` AFTER the Hub accepted the sign-out and before the origin wipe, so a refused request loses nothing, and the origin wipe skips the capture database when the warning did not run and captures wait. ConsequenceClass: `database-write` (stored user data deleted from this browser), recorded as `CAPTURE_QUEUE_DISCARD_CONSEQUENCE_CLASS`; a core flow, so no manifest and no `SECURITY.md` row. (3) Export format: one UNENCRYPTED ZIP (`fflate`, on demand, stored) with `captures.json` (`dude-savesphere-capture-export` v1) and `files/<capture>-<n>-<safe name>`; no owner hash, token or Hub address. (4) PD-187 says the queue is "wiped when a different owner signs in"; part A did that silently. The brief asks that the new owner be offered Export or Discard instead, so `reconcileOwner` now HOLDS a foreign queue (`ownerConflict`: no upload, no deletion, new captures refused) and the Hub web overlay prompts Export / Discard (two-step) / Decide later. The prompt appears once the new session's page loads (the session cookie already exists; the sign-in page does a full load), not before the sign-in request, because the owner id is only known after it. (5) A 401 path is unchanged (queue kept, 30-day expiry in the store); the sign-in page now shows "Sign in to upload N captures waiting in this browser." from the queue count. (6) Not covered: "Revoke all other sessions" and a session expiry never wipe anything (neither touches the queue); there is no automated browser pass of the real dialog (jsdom cannot observe the CDK initial-focus move), which stays an owner-owed live check.

### Milestone 901 (part A) - Desktop main-process and Agent side of capture

- **Deviations and decisions.** (1) The hotkey is persisted in device doc `quick-capture-hotkey` (PD-188, like `quick-launcher-hotkey`), not a desktop-preferences key; it is classified under "native-hotkeys" in the data-scope inventory. (2) The quick window never holds a path: files are opaque single-use ten-minute grants (`submit` takes grant ids), and the main window's drop path resolves `File` to a path in the preload. (3) Staged files are deleted right after the Hub accepts the capture (the 7-day purge removes any left behind), and attempt exhaustion keeps the last error code instead of `gave-up`. (4) The window is a vanilla placeholder page with its own sandboxed preload, built by `scripts/build-quick-capture.mjs` (not an Angular route). (5) `capture.discard` refuses unless `confirmed: true`; `capture.status` and the `capture.changed` push were added to the table. (6) Unenrolling or running standalone keeps the queue and reports `blockedBy`. (7) "Open inbox" in the tray opens `/savesphere/inbox`, which exists only on the Hub-served web, so the desktop route redirects. Live checks owed: hotkey on a real desktop, drag from Explorer into the quick window, a Hub round trip.

### Milestone 901 (part B) - Quick-capture window renderer UI

- **Deviations and decisions.** (1) The window's API grew three calls the plan did not list, because the brief's recent-captures list and Retry had no way to reach the Agent: `recent` (channel `dude:quickCapture:recent`, `capture.list` limited to five, mapped to key/state/error code/preview/file count only), `retry(key)` and `openInbox`; all sender- and frame-checked with exact arity and a strict key parser, pinned in `quick-capture.spec.ts`. `registerQuickCaptureHandlers` takes an optional third argument, the callback `main.ts` uses to show DUDE and send `savesphere:inbox`. (2) The window height went from 340 to 480 to fit the list and banners. (3) Theme: the page links the app's generated `theme.generated.css` (copied by the build script) and takes `data-theme` and `data-contrast` from `prefers-color-scheme` and `prefers-contrast`, which follow the native theme the app sets. Density, accent, UI size and font choices are NOT passed (main has no read access to the renderer's persisted appearance and the strict `dude:appearance:set` payload carries only mode and background), so the window always uses the default density and accent. Passing them is a follow-up that needs a main-side appearance source. (4) PD-188 says Enter saves and closes; the page shows the local ack first and hides itself 1.5 s after a save with nothing to read, staying open (until Esc) when main reports a reason the capture is waiting, and any key or click cancels the auto-hide. (5) The clipboard chip shows only a character count, never the text (a password manager's copy would otherwise be displayed). (6) No visual check in a real Electron window was possible here; jsdom specs cover behaviour, not layout.

### Milestone 902 (part A) - Android streaming transport, file queue, runner and target file

- **Deviations and decisions.** (1) The queue format is a contract between this JavaScript, the Kotlin intake and the Kotlin worker, documented in `apps/mobile/src/savesphere/capture/format.ts`: `envelope.json` uses the `CaptureEnvelope` names (`idempotencyKey`, `clientAt`, `title`) with `version: 1`, `channel` (`share-android` or `quick`), `files[{ name, mime, size, sha256|null, relPath }]` and optional `failures`; the spike's `key`, `createdAt` and `subject` are still read. `state.json` (JS only: the PD-164 status, attempts, next attempt), `upload-state.json` and `failed.json` are the PD-186 names; `failed.json` always wins over `state.json`. A startup sweep removes a `.partial` or envelope-less directory once its UUIDv7 time is one hour old (`CAPTURE_PARTIAL_SWEEP_AGE_MS`), never a complete capture and never a key this process is creating. (2) The brief put `target.json` in the capture directory; PD-186 puts it in `noBackupFilesDir/dude-uploader/`, which JavaScript cannot reach, so JavaScript builds the text (`target-file.ts`) and a small native `setCaptureUploadTarget` / `clearCaptureUploadTarget` in `dude-hub` (`UploaderTarget.kt`, no WorkManager) validates and writes it atomically. It carries `authorityEpoch` and `trustMode` on top of the PD-186 list (the worker rule "its authority epoch is checked" needs the epoch); both are public. It is kept in step by wrapping the enrollment persistence (`withUploaderTarget`, so every commit and save, including each trust refresh, rewrites it) and a sync in `DurableWorkbench.changed()` (disconnect, re-pairing, recovery). (3) Besides `putFileRange`, `dude-hub` gained `sha256Range`, `PrivateFiles.kt` (`resolvePrivateFile`: real path through `toRealPath`, which follows links on Windows too, strictly inside `files/savesphere-capture` or the cache) and `UploaderTarget.kt`; `request` and `putFileRange` share one bounded `jsonResult`. JVM tests (`FileRangeTest`, `UploaderTargetTest`, 17 tests, `org.json:json` added as a test-only dependency because android.jar's is a stub) cover streaming with an exact Content-Length, a wrong pin and wrong certificate with zero requests, every closed validation, redirect refusal, path and symlink escapes and no logging. (4) PD-186 makes the WorkManager job the ONE uploader; `CaptureQueueRunner` is the foreground drain until Milestone 903 and a fallback after it, and the screen must start one or the other, never both. It has no timer or AppState listener: the caller drains and may `abort()`. A picked file larger than 32 MiB has no whole-file SHA-256 (`sha256: null`; the per-chunk hashes still protect the upload), because the native hash is one range.

### Milestone 902 (part B) - Android share intake, trampoline and `takeLaunchRequest()`

- **Deviations and decisions.** (1) **Two share targets stay, told apart by label** (the PD-186 decision left to this milestone): the system share sheet lists "Save to SaveSphere" (`SaveSphereShareActivity`, label `@string/savesphere_share_label`) and "DUDE tool" (the `MainActivity` SEND filter, which now carries `android:label="@string/dude_share_tool_label"` through `with-share-intent.cjs`, the string living in the `dude-share` module). The spike's suggestion (only the new activity keeps the filter and forwards "Open in a tool") was not taken: the activity cannot know whether the SaveSphere category is on (that lives in SQLite), so Share-to-DUDE would break with SaveSphere off, and forwarding a share with its temporary read grant into the in-memory JS path needs an activity-to-activity hand-off the tool path was never built for. The MainActivity filter also covers `application/json`, `image/*` and the PEM types, so those shares list both targets too; the order in the sheet is the system's own ranking and is not controlled. (2) **The share activity confirms with a toast and returns the owner to the sender**; it does not open the app, so PD-186's "the share activity opens `...?shared=<key>`" is not built. The link shape stays valid (the trampoline, `parseCaptureLink` and the route validator accept `?shared=<key>`) for the widget's waiting count and Part C. (3) **The queue format is `format.ts`'s**, not a renamed `.partial` directory: `<key>/` is created with an empty `.partial` marker FILE first, files stream into `files/<NNN>-<safe name>` (64 KiB buffer, SHA-256 in the same loop, `fsync` per file), `envelope.json` is written last (temp, fsync, atomic move) and the marker removed; a kill leaves a marked directory that is never counted and is swept after an hour by the part A store. A failed intake removes its own directory. (4) **Components live in the module manifest** (`dude-savesphere-capture/android/src/main/AndroidManifest.xml`: the exported share activity with `*/*` SEND and SEND_MULTIPLE, translucent theme, `taskAffinity=""`, `excludeFromRecents`, `configChanges`; the non-exported `noHistory` trampoline), not in a config plugin, so Milestone 903's `with-savesphere-capture.cjs` only declares the widget receiver and the tile, strips `FOREGROUND_SERVICE` and the WorkManager foreground-service component, and asserts the merged set; it must not redeclare these two. The module declares no permission and has no WorkManager or network dependency (the privacy test scans for it). (5) **Content rules of the intake.** A share that is one `http(s)` URL is stored as `url` with no `text` (the same characters are not stored twice); other text is stored whole with no 256 KiB cap (part A's reconcile fails it as `text-too-large`), except beyond the parser's own bound of 1 Mi characters, which is dropped with a `text-too-large` failure entry (Android's Binder limit makes that unreachable for a real share). The title is cut to 300 characters, the display name to 512, a MIME the parser would refuse (`*/*`, garbage) becomes `application/octet-stream`, at most 50 files are kept (the rest is one `too-many-files` failure), and a file whose declared size does not fit in free space minus 16 MiB is a `not-enough-space` failure. Failure entries carry a closed code and the file's display name, never an error message or a path; non-`content:` URIs are refused. (6) **Trampoline and `takeLaunchRequest()`**: `LaunchRequests` holds ONE link in process memory and stores only an exact `dude://savesphere/capture[?mode=note|link|photo|?shared=<UUIDv7>]`; the trampoline starts MainActivity with the measured `ACTION_VIEW` + link, `OnNewIntent` records a capture link delivered while the app runs, and the module emits a payload-free `onLaunchRequest` event. `useCaptureIntake` (mounted once in `WorkbenchNavigator`, after storage and the router are ready) pulls the link on mount, on that event and on every AppState `active`, opens `/savesphere/capture[?...]`, then runs `reconcileCaptureQueue` (sweep, read, fail what can never be sent). `app/+native-intent.tsx` is untouched: an external `dude://savesphere/capture` link falls to `/(tabs)` and the pull opens the route. **Part C must add the static route `app/savesphere/capture.tsx`**: until it exists `/savesphere/capture` matches `app/savesphere/[id].tsx`.
- **Verification.** JVM tests (`CaptureIntakeTest`, `CaptureFormatTest`, `LaunchRequestsTest`, 25 tests, `./gradlew :dude-savesphere-capture:testDebugUnitTest` from `apps/mobile/android` with Android Studio's JBR as `JAVA_HOME`) cover the format, the marker-then-envelope order, hashes, a 40 MiB stream through the 64 KiB buffer, partial failures, limits and the strict link store; `capture-link.spec.ts` and `intake.spec.ts` (an envelope as org.json writes it, escaped slashes included, is read by `parseEnvelope`) and two privacy tests cover the TypeScript side and the manifest. **Device smoke (API 36 x86_64 emulator, a debug build side by side under another application ID, a debug-only sender that was not committed):** a text share, a link share, a two-file `SEND_MULTIPLE` share with text and a SHA-256 equal to `sha256sum` of the source, and a 300 MiB share (about 2 s, Java heap 5 MB) all produced complete captures in the format; killing the process 1 s into a 1.5 GB share left only `<key>/.partial` and a partial file, no envelope. Two findings from it: (a) with a plain new-task launch a second share that arrives while the first is still copying was HANDED TO THE RUNNING INSTANCE and lost (2 of 3 rapid text shares), so the activity declares `android:documentLaunchMode="always"` (every share is its own instance; 3 of 3 afterwards) and also copies any intent delivered to `onNewIntent`; (b) the real share sheet GROUPS the two DUDE activities of one app under one entry with an expander: expanded it lists "DUDE Preview" (the app name, for the tool path) and "Save to SaveSphere", and "DUDE tool" shows as the sub-label only when the tool target is listed on its own (the filter label does not replace the app name). The two targets are therefore distinguishable but not both named "DUDE tool"/"Save to SaveSphere" everywhere; renaming the tool target further would mean renaming the launcher label, which is not done. NOT verified on a device: the trampoline and `takeLaunchRequest()` (the trampoline is not exported and the capture route is Part C), the toast text, and real third-party senders (Photos, Files, Chrome), which stay in the owed live pass.

### Milestone 902 (part C) - Android capture screen, pickers and the AGENTS.md amendment

- **Deviations and decisions.** (1) `SaveSphereRuntime` gained `captureHub()` (the attached device session and this device's id; null without an enrollment), because the part A runner needs the device caller and nothing else exposed it; `capture/capture-runtime.ts` builds one runner per runtime that reaches whichever session is attached, behind the single `startForegroundDrain()` seam with a `setForegroundDrainAllowed()` gate for Milestone 903 (the screen never constructs a runner; one AppState listener stops every drain when the app leaves the foreground). The screen drains on open, on return to the foreground, after a save and on "Upload now" (forced), so until Milestone 903 the foreground runner is the uploader. (2) Pickers: the document picker uses `copyToCacheDirectory: false` (a SAF `content:` URI that the part A `copyIn` streams into the queue, so the queue holds the only copy; expo-file-system supports `content:` sources, but a real SAF `File.copy` is NOT verified on a device), the Photo Picker allows several photos and videos, and the camera is the system camera through `expo-image-picker` after `requestCameraPermissionsAsync()` for the already declared `CAMERA` permission; no dependency or permission was added. Picker cache copies are deleted after the queue copy. (3) A link capture accepts one `http`/`https` address with no spaces and is sent as `url` with the remark; the screen says it will be saved as a bookmark for its host. (4) The repo has no React Native component test setup, so the rules are pure (`screen-model.ts`, `foreground-drain.ts`) with specs, plus `capture-route.spec.ts` (expo-router's own `sortRoutes` puts `savesphere/capture` before `savesphere/[id]`). (5) Capture is allowed with SaveSphere off or no Hub: saving is local, and a banner ("Waiting for Hub", "SaveSphere is off") states the reason while the queue waits. (6) The entry point is a Capture button at the top of the SaveSphere tab. NOT verified on a device: the screen's layout, the pickers, the camera permission flow and a trampoline-to-screen launch.


### Milestone 903 (part A) - Kotlin WorkManager capture upload worker

- **Deviations and decisions.** (1) The worker, the foreground drain and the app-open hook share one in-process `UploadLock` (`CaptureUploadCoordination.kt`): every trigger (share intake, capture-screen save, app open, target write) enqueues the unique work with REPLACE unless the worker is running, in which case it is nudged and passes again before it ends; the JS foreground drain takes the lock through `beginCaptureForegroundUpload` (a 20 minute lease), so the two are never uploading together. (2) WorkManager's maximum backoff is a fixed 5 hours, so the 15 s to 30 min waiting is the worker's own delayed re-enqueue (`CaptureRunPolicy`); the work is not expedited, so no foreground service is used. (3) `last-run.json` (closed words and counts) in the uploader directory carries the last run's outcome to the app (`captureUploadStatus`); no content or path is in it. (4) `dude-savesphere-capture` now depends on `:dude-hub` so the share activity can call `CaptureUploadScheduler.schedule`. (5) WorkManager 2.12.0 adds to the merged manifest: WAKE_LOCK, RECEIVE_BOOT_COMPLETED, FOREGROUND_SERVICE, ACCESS_NETWORK_STATE, the `SystemForegroundService`, `SystemJobService`, `RescheduleReceiver`, `DiagnosticsReceiver`, the `ForceStopRunnable` receiver and the `WorkManagerInitializer` startup provider; the manifest strips are part B. The on-device smoke is unverified (JVM tests only).

### Milestone 903 (part B) - Android widget, Quick Settings tile, config plugin strips and the privacy test

- **Deviations and decisions.** (1) **The widget receiver and the tile are declared in the module manifest** (`dude-savesphere-capture/android/src/main/AndroidManifest.xml`, beside the share activity and the trampoline), not in `with-savesphere-capture.cjs` as PD-186 and the spike patch had it: one place declares every capture component, and the merged release manifest is the proof. The plugin (registered after `with-share-intent.cjs`) only does what a library manifest cannot: it adds `tools:node="remove"` for `android.permission.FOREGROUND_SERVICE` and `androidx.work.impl.foreground.SystemForegroundService`, and refuses a generated app manifest that exports anything but `.MainActivity`. `WAKE_LOCK` and `RECEIVE_BOOT_COMPLETED` went into `allowedPermissions` of `with-android-privacy.cjs`. (2) **The widget refresh contract is a payload-free explicit broadcast**, `CaptureQueueEvents.ACTION` in `dude-hub` (`expo.modules.dudehub.action.CAPTURE_QUEUE_CHANGED`), instead of an in-process listener interface: the upload job often runs in a process that never loaded the capture module, so a listener registered at module start would not exist there, and `dude-hub` cannot depend on the module that owns the widget. The receiver declares the action next to `APPWIDGET_UPDATE` (still `exported="false"`; a same-app explicit broadcast reaches it) and recounts directories (`WaitingCount`: complete captures, names and two existence checks, "99+" above 99). Senders: the worker (`notifyQueueChanged()` and the end of every run), `CaptureUploadScheduler.schedule()` (so the share intake, a save and an app open too) and a new `refreshWidget` module function that `useCaptureIntake` calls when the app leaves or returns to the foreground (a save or a discard made in JavaScript is otherwise invisible to Kotlin). (3) The widget has Note, Link and Photo buttons and a count that opens the bare capture route; "Photo" means `mode=photo`, whose screen offers photos and files, so there is no separate Files button. The tile opens `?mode=note`. Tile subtitle is the count. Both open only `SaveSphereLaunchActivity`. Colours are resource colours: the app's light and dark base tokens (`values`, `values-night`) and wallpaper colours on Android 12+ (`values-v31`); the design-token lint does not scan native resources. (4) **`mobile-native-privacy.test.mjs`** asserts the exact merged RELEASE permission set (the six plus the own-package `DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`) and the exported set of six (`MainActivity`, `SaveSphereShareActivity`, `SaveSphereTileService`, `SystemJobService`, and the two `DUMP`-guarded `DiagnosticsReceiver` and `ProfileInstallReceiver`) from `app/build/intermediates/packaged_manifests/release/processReleaseManifestForPackage/AndroidManifest.xml`. That file is a build product: the test skips loudly when it is absent or older than a manifest, plugin or module build file, and fails instead when CI sets `DUDE_REQUIRE_MERGED_RELEASE_MANIFEST=1` (CI does not set it yet; add it to the package job after the release build). It also asserts the module manifests (export set, tile permission, widget actions equal to the Kotlin constant), the trampoline-only launch rule, the log allowlist in `dude-hub` and the foreground-service strip. (5) **Verification.** JVM tests (`CaptureLaunchLinksTest`, `WaitingCountTest`, `CaptureQueueEventsTest`; 32 and 96 tests in the capture and hub modules) and a real `processReleaseManifestForPackage` after `expo prebuild` (the merged manifest has no `FOREGROUND_SERVICE` and no `SystemForegroundService`). Device smoke (API 36 x86_64 emulator, a debug build side by side under the application ID suffix `.smoke903`): the install grants `WAKE_LOCK` and `RECEIVE_BOOT_COMPLETED` and no `FOREGROUND_SERVICE`, and `cmd statusbar click-tile` on `SaveSphereTileService` started `SaveSphereLaunchActivity` (a `PendingIntent`, the API 34+ path) and then `MainActivity` with the capture link. NOT verified on a device: placing the widget and its buttons, the count refresh on screen, the pre-34 tile call (API 29), a non-Pixel launcher, a tile tap on a locked screen and `takeLaunchRequest()` after an OS kill; they stay in the owed live pass.


### Milestone 904 - Track A gate: replay, ingest-token, SSRF and vault-leak suites, Android capture flows

- **Matrix (channel x scenario, Hub-side specs are new; client specs are the existing ones).** Scenarios: A offline burst replayed with the SAME key (in order, reversed, parallel; 200 `duplicate:true`, one item, one receipt, one audit row); B lost receipt (replay after the answer was dropped); C crash between upload and capture post (upload session reused, `restartService`); D different key, same URL or sha256 (one item, one `seen-again` event, inbox reason `duplicate`, "Captured again" block, repeat upload not adopted, no orphan blob); E queue held offline past the 24 h upload expiry (404, re-upload, same key, one item).

  | Channel | Hub-side A-E | Client side (existing) |
  |---|---|---|
  | quick (desktop Agent) | `server/savesphere-capture-replay.spec.ts` (device) | `device-agent/src/savesphere/capture/capture-runtime.spec.ts`, queue and runner specs |
  | drop (desktop) | `savesphere-capture-replay.spec.ts` (device) | same |
  | share-android | `savesphere-capture-replay.spec.ts` (device) | `apps/mobile/src/savesphere/capture/{runner,queue,upload-job,intake}.spec.ts`, JVM `CaptureQueueMachine` tests |
  | quick / note from Android | `savesphere-capture-replay.spec.ts` (device) | `apps/mobile/src/savesphere/capture/*.spec.ts` |
  | share-pwa, web capture box, bookmarklet | `savesphere-capture-replay.spec.ts` (owner session) | `apps/web/src/app/core/savesphere/savesphere-capture-queue*.spec.ts` |
  | ingest (token) | `savesphere-capture-replay.spec.ts` (own receipt namespace per token), `savesphere-ingest-security.spec.ts` | `ingest-test-helpers`, `ingest.spec.ts` |
  | server-side five (mail-forward, gmail, graph-mail, teams, imap) | `capture/capture-service.spec.ts` (derived keys), 400 on every HTTP route in `savesphere-ingest-security.spec.ts` | none (no producer yet) |

  Ingest-token suite (`savesphere-ingest-security.spec.ts`, 16 tests): scope matrix, revoked, rotated and expired tokens on every upload verb, wrong-principal upload session (404), separate capture and upload rate buckets with `Retry-After`, channel allowlist, exact extension-origin CORS (no credentials, `Vary: Origin`, none on owner routes), cross-site bearer guard, robust 413 via `app.inject` (512 KiB capture, 64 KiB elsewhere, chunk size), and no secret, URL, text or key in log, outbox or audit with every audit event in the closed `HUB_AUDIT_EVENTS`. SSRF (`savesphere-ssrf-e2e.spec.ts`, 33 tests): 17 blocked literal and name forms through `/ingest/captures` and the metadata job, readable-text job (extractor never called), archive job (no spawn), redirect to a private or metadata address refused at the hop (target never requested), DNS rebinding in both orders, and no resolved or private address in any owner response, job result, log or audit row. Vault leak (`savesphere-capture-vault-leak.spec.ts`, 7 tests): live unlocked vault, every Hub-side channel run, vault tables byte-identical, no vault type, id, blob ref, FTS or feed row, no capture credential reaches the vault, capture sources import no vault module; the Android half is the new `apps/mobile/src/savesphere/capture/vault-guard.spec.ts` (3 tests, JS and Kotlin), the Agent half is the existing capture-runtime vault case.
- **Bug found and fixed.** A capture that named an upload which had EXPIRED, ABORTED or FAILED answered 409 `upload-not-complete`, but the web, Agent and Android queue runners recover (re-upload) only on 404/410, so a queue that waited past the 24 h idle expiry dead-ended. `createDbCaptureUploads.find` now treats those states as not found (404 `not-found`); regression tests in `capture-service.spec.ts` and the replay spec.
- **Deviations and decisions.** (1) A blocked fetch ends `fetch_state='blocked'` (the existing PD-190 state), not `failed`. (2) The 413 tests use `app.inject` (no socket) because a real oversize POST hit ECONNRESET in M895. (3) `startUploadHub` gained a `readableText` option. (4) `capture-refused` audit detail keys are `channel`, `outboxRef`, `reason`. (5) The Maestro flows are `.maestro/live/04-capture.yaml` and `04-capture-share.yaml`, NOT `.maestro/04-capture.yaml`: the SaveSphere tab does not exist before pairing, which Maestro cannot do, and `scripts/mobile-e2e.mjs` runs every root-level flow in CI (a root flow would fail there). They follow `live/vault-unlock-and-copy.yaml` and need no registration beyond the run commands in their headers.
- **Open items.** Both Maestro flows are NOT executed (no Maestro or device here); the Kotlin worker was not run (no Gradle). The attachment-add route still answers 409 for an expired upload (only capture changed). The archive fetch is not DNS-pinned (PD-191). A schema-invalid body on an unauthenticated POST answers 400 before 401 (Fastify validates before the preHandler). The fetch error code distinguishes `address` from `dns`, a small internal-name oracle for a leaked ingest token. Pairing-code creation failed after a few devices in one test hub (not diagnosed; the specs reuse devices).

- **Bundle.** Track A had grown the initial bundle (default build 1.41 MB, 12.07 kB over the 1.40 MB warning; Hub web build 1.47 MB). Moved out of it, behaviour unchanged: (1) the capture queue service, store and runner (about 25 kB) are a lazy chunk behind `LazyCaptureQueue` (`savesphere-capture-queue.lazy.ts`, a plain class built by a provider factory so the default build does not keep it): it is the Hub build's `CAPTURE_SUBMITTER`, `CAPTURE_QUEUE_VIEW` and `CAPTURE_QUEUE_CONTROL`, mirrors the real service's signals, loads and starts the queue when the browser is idle after bootstrap (`requestIdleCallback`, 3 s timeout) and at once on a submit, Retry, Discard, `refresh`, `readAll`, `wipe` or `resumeAfterOwnerChange`, so the sign-out check and Clear all data never decide on an unloaded queue (`SAVESPHERE_CAPTURE_QUEUE_PROVIDERS` became `provideSaveSphereCaptureQueue()`); the database name and wipe moved to `savesphere-capture-db.ts` and the token to `savesphere-capture-submitter.token.ts` (the default submitter loads on the first submit) so eager code can name them; (2) the sidebar Inbox link and badge (inbox store and view model) are `SaveSphereSidebarInboxLink` inside `@defer (on immediate)`; (3) the window drop router loads `planDrop` (capture and bookmark rules) when a capture drop lands, with `isCaptureDrag` and `isSaveSphereDropRoute` in `savesphere-drop-target.ts`; (4) three eager files imported the `@dude/contracts/hub` barrel, which pulled every Hub wire schema (about 27 kB default, 50 kB Hub) into main, and now import `hub/owner-view-topics`, `hub/notification-event` and `hub/notifications.schema` (type only). Initial total: default 1.41 MB to 1.35 MB, Hub web 1.47 MB to 1.36 MB; both under the 1.40 MB warning. A new idle-load window means a share-target capture waits for the idle callback (3 s at most) before it starts uploading.

### Milestone 905 (part A) - Hub mail pipeline core

(1) **One worker kind, files not lines.** `mail.parse` (`savesphere/mail/mail-worker.ts`, registered in `workers/worker-job-handlers.ts`, not a queue kind) reads the raw message from an input file and writes `mail.json` plus one `att-<n>.bin` per attachment into the run's directory; `mail-parser.ts` (`createMailParser`) checks the 25 MiB cap BEFORE a file is written, runs the job with a 15 s parent timeout and `--max-old-space-size=256`, holds a slot semaphore of 2 (`MAIL_WORKER_CONCURRENCY`, a constant and an option), reads the files back as `ParsedMail` (attachments as `Buffer`) and removes the directory. `postal-mime` 4.2.1 runs with its defaults, loaded lazily in the child. Outcomes are values: `unparseable` (a parser rejection, its code kept, for example `EMAXNESTINGDEPTH`), `too-large`, `timeout` and `out-of-memory` are `retryable: false`; `crashed` and `unavailable` are `true`. The dependency is pinned exactly (`4.2.1`), not caret like `linkedom`, because the brief said to pin.
(2) **The conversion runs in the worker, with the existing converter.** `mail-body.ts` builds a `linkedom` DOM (the HTML wrapped like a page: for a bare fragment `linkedom` leaves `document.body` empty) and calls `htmlToMarkdown`; HTML over 5 MiB, refused by the pre-scan or over 120,000 elements is skipped (`htmlState: 'skipped'`) and the text part is used, with a line in the section saying so. A text-only message is `plain`: the service builds it with `plainTextToIR`, so nothing in it is ever read as Markdown. `htmlToMarkdown` gained `ConvertOptions.cidImages` (Content-ID to `{ href, name }`): an `img` with `cid:<id>` becomes `[image: name](href)` when the id is in the map and is dropped when it is not; the `href` is built by the caller (`/api/v1/savesphere/blobs/<sha256>`), nothing from the HTML reaches it. The worker computes each attachment's SHA-256, so the link is final before anything is stored; `storableAttachmentFlags` is the one predicate (at most 20 MiB each, 50 a message) the worker and the service share, so a link never points at a skipped attachment. All 56 hostile vectors (30 Hub + 26 mail; the brief said 29) run through `mailBodyOf` and then through `sectionBlocks`, asserting only http(s) and mailto link targets.
(3) **Threads.** `message-id.ts`: ids are normalized (inside the brackets, lower case, no whitespace); the thread key is the root, the first `References` id, else `In-Reply-To`, else the message's own id (the subject never groups). The service looks every id the message names up in `mail_messages`, then in `mail_threads`, among LIVE notes only, so a reply whose chain lost its root and an original that arrives after its reply both join the thread; otherwise a new note is created. A message without a Message-ID gets `no-id-<40 hex of the raw bytes>@dude.invalid`.
(4) **`MailCaptureService`** (`mail-capture-service.ts`, built into `createHubSaveSphere` as `.mail` and into `run` with the pool parser; no route yet): `capture({ parsed, raw, channel, sourceId?, account?, actor?, receiptScope? })` and `captureRaw(raw, ...)` (parse, then capture; an unparseable, oversize, timed-out or out-of-memory message is audited `savesphere.capture-refused` with `{ channel, reason, bytes }` and returned as `{ ok: false, reason, retryable }`). Blobs are put BEFORE the transaction; the section, attachments, both mail tables, the `capture_events` row, the receipt and the audit row are ONE transaction. The idempotency key is `deriveCaptureKey(channel, sourceId ?? messageId)` (hashed again with `receiptScope`, like `CaptureCaller`); a redelivery answers the first receipt (`replay: true`, nothing written). The same Message-ID by another channel is `seen-again`: a `capture_events` `seen-again` row, `returnToInbox(..., 'duplicate')`, receipt `seen-again`, `capture-duplicate` audit, NO new section (PD-185 appends "captured again" text for ordinary captures; mail never re-appends). A new message in a thread appends a section (a level-2 heading `Sender · date · subject`, then the body, then the attachment list) and `returnToInbox(..., 'capture')`; the first message creates the note (title = subject without reply and forward prefixes, `source_meta` `{ channel, sourceId, mail, messageId, threadKey, account?, from? }`, inbox reason `capture`). A note in the trash is never appended to: the thread gets a fresh note and the `mail_threads` row is repointed. Audit reuses `capture-received` (adds `thread: new|appended` and `skipped`); no event was added.
(5) **PD-204 for mail.** A section is built in three modes until one fits: `markdown`, `plain` (the body text as plain paragraphs), `stub` (one line: too large to show, the original is attached). A body over 2 MiB of source goes straight to the stub; an append is checked against `min(DocStore state limit, 3.5 MiB)`. A mail is never turned into a `file` item (there is always a note for the owner) and never refused for size once it parsed.
(6) **Raw message role.** The brief and PD-182 say the raw `.eml` is an `original` attachment, but the Hub allows an `original` only on a `file` (and, for an archive, a `bookmark`) item, at most one per item, and `import-package.ts` refuses an export whose note has an `original`; a thread has one raw message per message. So every raw `.eml` is an ordinary `attachment` of the note (`<subject slug>.eml`, `message/rfc822`). If an `original` on a note is wanted, the service rules, the import verifier and the export of `bookmark` originals (a separate gap) need a decision first.
(7) **Migration 0019** (`mail-threads`): `mail_threads` (`thread_key` PK, `item_id`, `last_message_id`, `updated_at`) and `mail_messages` (`message_id` PK, `thread_key`, `item_id`, `created_at`), both cascading from `items`, no feed rows, both in `SAVESPHERE_KEPT_TABLES` (a restored Hub must not start a second note for a thread or re-add a message); the 0018 spec now opens `SAVESPHERE_MIGRATIONS.slice(0, 18)`.
(8) **Deviations.** The owner-visible "unparseable mail" record is the audit row only: storing every unparseable message as an inbox item would let anyone who can reach `save@` fill the disk, and the sender allowlist (part B) cannot run on a message that does not parse; Milestone 906 decides the surface (for example a counter on the allowlist screen). `ParsedMail.headers` keeps only `dkim-signature`, `from`, `sender`, `reply-to`, `return-path`, `list-id` and `delivered-to`; DKIM itself works on the raw bytes. The sender allowlist, DKIM, the `x-dude-*` headers and `POST /api/v1/ingest/mail` are NOT built (part B).
(9) **Not verified / owed.** Only synthetic RFC 822 (no real Gmail, Outlook or Cloudflare-forwarded mail); the heap ceiling does not bound attachment bytes (the input cap and the concurrency cap are the guard); a mail HTML conversion that quotes the whole earlier thread (a reply carries the history) is shown as is, so a long thread note repeats text; no memory measurement of two concurrent 25 MiB parses; the production `run` wiring is compiled but not started; `hub:compile`, the full suite and lint were not run (the orchestrator's gates).


### Milestone 905 (part B) - mail ingest route, ingest:mail scope, sender allowlist, owner settings routes

(1) **Contract** (`savesphere-mail.schema.ts`, `HUB_INGEST_PATHS.mail`): `INGEST_SCOPES` gains `ingest:mail` (a token minted earlier never has it). `POST /api/v1/ingest/mail` takes the raw `message/rfc822` body; headers `x-dude-raw-size` (required, 1 to 9 digits, must equal the body's byte count else 400 `invalid`), `x-dude-cf-auth` (required, closed `MAIL_CF_AUTH_VERDICTS`: `dmarc=pass|dmarc=fail|dmarc=none|unavailable`, only `dmarc=pass` authenticates), `x-dude-envelope-from` and `x-dude-envelope-to` (optional, informational; the recipient is stored as the capture's `account` when it is a well-formed address, the envelope sender is never used). The headers are checked with the `MailIngestHeaders` schema INSIDE the handler, after authentication, not as a Fastify `headers` schema (Fastify validates before the credential, the M904 "400 before 401" limitation). Answers: 201 `accepted` (new capture), 200 `accepted` with `duplicate: true` (replay of the Message-ID, or the same Message-ID by other bytes: nothing added), 200 `dropped` with a closed `MAIL_DROP_REASONS` reason (`unauthenticated`, `sender-not-allowed`, `unparseable`, `too-large`, `no-sender`), 503 + `Retry-After: 30` for a transient Hub failure (a retryable parser failure, or no mail pipeline: the Worker throws and the sender retries; a Hub with no mail service never drops), 413 only for more than 25 MiB (`MAIL_INGEST_MAX_BYTES`, exactly 25 MiB is accepted), 429 with `Retry-After`.
(2) **Own parser and limit, route-scoped.** The route is registered in its own Fastify scope that REMOVES every content-type parser and adds `message/rfc822` (`parseAs: 'buffer'`, 25 MiB); JSON or any other type on this path is a 4xx. The credential is an `onRequest` hook (`requireIngest('ingest:mail')`), so an unauthenticated 25 MiB post is a 401 before the body is read (specced: 25 MiB + 1 is 401 without a token and 413 with one). The request guard admits `message/rfc822` on exactly `POST /api/v1/ingest/mail` (it admitted only JSON and the upload chunk). Every other route keeps 64 KiB (specced against `/ingest/uploads`).
(3) **Rate policy.** `INGEST_MAIL_POLICY` 30 per minute, burst 30, per token id, its own bucket (`checkIngestToken(id, 'ingest:mail')`); the capture and upload buckets never draw on it. The existing per-address failure bucket, IP-block counting and `ingest.auth-failed` audit apply as for every ingest route; a capture, upload or ping token is 403 (scope), an `ingest:mail` token is 403 on every other ingest route and 401 on owner routes.
(4) **Sender decision** (`savesphere/mail/mail-auth.ts`, pure): authenticated = an aligned Hub DKIM pass OR the Worker's `dmarc=pass`; the allowlist then applies to the From address the PARSER read (normalised lower case). Alignment is relaxed without the public-suffix list: the `d=` domain equals the From domain or is a parent of it and has at least two labels (`d=com` never aligns). `DkimVerifier` (`verify(raw): Promise<DkimVerdict>`, `pass` carries the passing `d=` domains; `policy` is the `l=` case) is injectable through `createHubSaveSphere({ mail: { dkim } })`; the default `notVerifiedDkim` verifies nothing, so only the Worker verdict authenticates until Milestone 906 wires `mailauth`. `Authentication-Results` is never read from the message (specced with a message that forges it).
(5) **Order and fail closed.** `MailIngestService` (`mail-ingest-service.ts`, built into `createHubSaveSphere` as `.mailIngest`, passed to the server as `saveSphereMail`): an EMPTY allowlist drops everything as `sender-not-allowed` BEFORE a worker starts; then parse; then decide; then `MailCaptureService.capture` (channel `mail-forward`, actor `system:<tokenId>`). A parser rejection (`unparseable`, and the parser's `timeout` and `out-of-memory`, which are properties of the message) is a drop `unparseable`, `too-large` a drop `too-large`; a `SaveSphereError` `limit-exceeded` or `invalid` from the capture is a drop, anything else (including `crashed`/`unavailable`) is a 5xx. No receipt scope: the idempotency key is `deriveCaptureKey('mail-forward', messageId)`, so a rotated token still replays to `duplicate: true`.
(6) **Allowlist and counters need NO migration**: both are `settings` rows (kept in backups): `capture.mail-allowlist` (JSON array, at most 200 normalised entries, exact addresses and `@domain`; a domain entry never covers subdomains; `*` is not accepted in a local part so a wildcard can never read as an address; internationalised names must be in `xn--` form) and `capture.mail-stats` (accepted, duplicates, dropped by reason, last received, last accepted). A counter moves in the same transaction as its audit row. Routes: `GET|PUT /api/v1/savesphere/settings/mail-allowlist` (owner; PUT also step-up, replaces, normalises and de-duplicates, 400 for an invalid entry or more than 200, audited `savesphere.mail-settings-updated` with count, added, removed) and `GET /api/v1/savesphere/settings/mail` (owner: `allowlistSize`, `accepted`, `duplicates`, `dropped{reason}`, `unparseable` (equals `dropped.unparseable`, kept because the brief names it), `lastReceivedAt`, `lastAcceptedAt`): the owner-visible record of dropped and unparseable mail, counts only. A device token is 403 and an ingest token 401 on all three.
(7) **Audit** (closed list): `savesphere.mail-received` (`itemId`, `by` `dkim|worker-dmarc`, `thread`, `duplicate`, `bytes`, `skipped`; actor system with the token id), `savesphere.mail-dropped` (outcome `denied`, `reason`, `bytes`, `cfAuth`), `savesphere.mail-settings-updated`. A message accepted also writes the capture service's own `capture-received`. No row, log line or outbox payload holds an address, a subject, a body or the token (specced by scanning all three). The web `AUDIT_EVENT_LABELS` has the three labels.
(8) **api-client**: `ingestMail(token, raw, { cfAuth, envelopeFrom?, envelopeTo? })` (sets `content-type` and `x-dude-raw-size` itself), `saveSphereGetMailAllowlist`, `saveSphereSetMailAllowlist`, `saveSphereGetMailSettings`; parity entries added. Route gating needed no allowlist entry: `/api/v1/ingest/` is already a documented prefix, and the owner routes are covered by the generic probes.
(9) **Web**: the token panel offers an `ingest:mail` ("Mail") scope chip; the form refuses a mail scope together with another ("A mail token holds no other scope"), because the Worker's token should not also be able to capture. The allowlist screen and editor are NOT built (no `HubAdminPort` methods, not trivial; Milestone 907's setup UI covers them).
(10) **Raw `.eml` role (part A decision restated):** it stays an ordinary `attachment` of the note, not `original`, because the Hub allows an `original` only on `file` (and archived `bookmark`) items.
(11) **Changed existing specs:** the M904 scope-matrix test minted an unknown scope with the name `ingest:mail` (now valid; it uses `ingest:admin`), `ingest.schema.spec.ts` (scope list), `ingest.spec.ts` (route inventory) and the web capture-token spec (options, label, mail-alone rule).
(12) **Not verified / owed.** No Cloudflare Worker exists yet (Milestone 906), so the Worker's header normalisation, its retry behaviour and a real forwarded message have not met this route; the DKIM leg is the `not-verified` default (the verdict paths are specced with an injected verifier); the route spec uses a deterministic stand-in parser for the matrix and the real worker-pool parser for one multipart message, one replay and one nesting bomb; memory of two concurrent 25 MiB parses behind this route is not measured; `dist/hub/dude-hub.cjs` was not rebuilt and the production `run` wiring (`saveSphereMail`) is compiled by `tsc` only; the web specs were run targeted (tokens, token panel, security settings), not the full suite.


### Milestone 906 (part A) - DKIM verification in the Hub (mailauth strict, worker pool)

(1) **Dependency and wrapper.** `mailauth` 8.2.0 pinned exactly in `apps/hub`, imported ONLY as `mailauth/lib/dkim/verify`, lazily inside `verifyDkimSignatures` (`savesphere/mail/dkim-verify.ts`), always `strict: true`, `maxSignatures: 10` (`DKIM_MAX_SIGNATURES`), `minBitLength` 1024. Per signature the wrapper returns `{ domain, selector, result, aligned, reason }` with `result` `pass|fail|neutral|policy|temperror|permerror`: a library `pass` with `status.underSized > 0` (an `l=` tail) is `policy`, never `pass` (RFC 6376 section 8.2; true even for an unmodified `l=` message); a missing, revoked, unusable or ambiguous key (two `p=` records at one name) is `permerror`; an expired signature or a malformed one (including `l=` beyond the body) is `fail`; a resolver failure is `temperror`; the library's nameless "message not signed" row is dropped, so an unsigned message has no verdicts. `summariseDkim` folds them into the existing `DkimVerdict`: `pass` (with the domains) ONLY for a passing AND aligned signature, else `temperror` > `policy` > `fail`, `none` when unsigned.
(2) **Alignment rule chosen.** The library's own `status.aligned`: relaxed DMARC alignment between `d=` and the author domain of the ONE From header through the Public Suffix List (`tldts`, already a `mailauth` dependency), so a subdomain signer (`d=mail.example.org`, From `example.org`) aligns, `d=co.uk` or `d=com` never does, and two From headers align nothing. No hand-built suffix list was needed. On top of it the existing `isAligned` in `mail-auth.ts` (the `d=` domain equals the From domain or is a PARENT of it, at least two labels) still runs against the From address the PARSER read, so a signer that is a CHILD of the From domain is the one case the library accepts and the Hub does not (conservative, not changed).
(3) **Where it runs: a second worker kind `mail.dkim`, not a step inside `mail.parse`** (`dkim-worker.ts`, registered in `workers/worker-job-handlers.ts`, not a queue kind). Reason: DKIM is needed only for some messages and other channels (Gmail, IMAP) parse without it, so folding it into the parse job would charge every parse about 170 MB and couple two failure modes. The cap stays honest through ONE `createMailSlots()` (`mail-slots.ts`, the semaphore that used to live inside `createMailParser`, which now takes `slots`): `run.ts` builds one and gives it to the parser and to the verifier, so parse and DKIM children together never exceed `MAIL_WORKER_CONCURRENCY` (2); specced with one slot and a parse plus two verifications (never overlap) and with the default cap over four. Limits are the parse's: 15 s wall clock killed by the parent, `--max-old-space-size=256`, the 25 MiB input cap checked before a file is written. A timeout or out-of-memory is `fail` (a property of the message), a crash or protocol failure is `temperror`.
(4) **The child has no network; DNS stays in the Hub.** `dkim-verifier.ts` reads `d=` and `s=` of the first 10 DKIM-Signature fields of the HEADER block (a few KB, nothing is decided from it), builds `<selector>._domainkey.<domain>` names (well-formed ASCII DNS names only; a non-ASCII `d=` goes through `domainToASCII`, which runs only then because it reads its input as a URL host), looks them up in parallel with an INJECTABLE `DkimTxtResolver` (a 3 s bound each; "no record" kept apart from "a failure that may pass") and passes the answers in the payload. The child's resolver serves only those answers; a name the Hub did not fetch is "no key". So the specs inject a fake resolver and no spec makes a DNS query. The Hub had no TXT resolver (`net/safe-fetch` resolves addresses only, and a TXT query has no connection to guard), so the production default `systemTxtResolver` is `node:dns/promises` with a 2 s timeout and two tries. Shortcuts: no signature means `none` with no DNS and no child; every lookup failed means `temperror` with no child.
(5) **Ingest changes (minimal).** `run.ts` wires `createDkimVerifier` as the real verifier (the `not-verified` default stays for a `createHubSaveSphere` built without one, i.e. specs). `MailIngestService` skips the Hub's DKIM when the Worker already said `dmarc=pass` (the legs are an OR, so it could change only the `by` label, and it would cost a DNS round and a 170 MB child on the common path); with any other verdict it verifies. A `temperror` with no other authentication throws `MailTransientError('dkim-unavailable')` (the route's existing 503 plus `Retry-After: 30`, nothing counted as dropped) but ONLY for a sender the owner listed; for anyone else a retry cannot change the answer, so it is a dropped `unauthenticated`. A permanent DKIM failure is the same dropped 200 as before.
(6) **The oracle.** The spike's hand-rolled verifier is ported to TypeScript as `dkim-oracle.ts` (spec-only, never imported by production) and `dkim-verify.spec.ts` runs ONE 31-row conformance table through the wrapper and the oracle and requires the same verdict and alignment on every row: the spike's 22 cases (all four canonicalization pairs, RSA and Ed25519, whitespace rewrap, trailing blank lines, body and header tamper, From swap, an added header, expiry before and after, unsigned, foreign `d=`, subdomain `d=`, `l=` attack and unmodified, `l=` beyond the body, missing key, DNS failure, revoked key, 1024-bit key, duplicate From) plus a rotated key, a SERVFAIL, a 2048-bit requirement and the multi-signature and forwarder-only cases. Specs sign with `mailauth`'s signer (`mailauth/lib/dkim/sign`, spec-only, independent of both verifiers) and generated keys (RSA-2048, RSA-1024, Ed25519). Two spec-only normalisations: the oracle's `neutral` for a key problem is compared as `permerror`, and its relaxed alignment has no suffix list (the names used make no difference).
(7) **Specs (targeted run: 240 passing).** `dkim-verify.spec.ts` (43), `dkim-verifier.spec.ts` (19: key names, a real child over a fake resolver, the table verdicts across the process boundary, the lookup bound under fake `setTimeout` only, spin killed by the parent, heap exhaustion, crash, input cap, a message at the 25 MiB cap verified inside the 256 MB heap ceiling with the child's reported RSS under 700 MB, shared slots), `server/savesphere-mail-dkim-routes.spec.ts` (11: the REAL parser and verifier behind `POST /api/v1/ingest/mail`: a DKIM pass aligned with From authenticates with `unavailable`, ed25519, a subdomain signer, the Worker `dmarc=pass` alone authenticates and starts no DKIM work, tampered body or header, `l=` plus appended text, missing and rotated keys and a foreign signer are dropped `unauthenticated` as 200, a DNS failure is 503 with `Retry-After` and counts nothing and the retry succeeds, retried only when the Worker verdict did not authenticate, not retried for an unlisted sender, a failed lookup of another signature does not matter, the limits of the child, and no address or subject in any audit row).
(8) **Not verified / owed.** Only synthetic mail signed here: no real Gmail, Outlook or Cloudflare-forwarded message, no real DNS (so CNAME'd selectors, multi-string TXT records and real resolver errors are untested beyond the fake's codes), no IDN signer beyond the name conversion, no ARC (the library's ARC code runs but its result is ignored). The memory figure is the child alone with RSS reported by the child itself; the spike's +170 MB was measured on the main thread, and two concurrent 25 MiB DKIM children behind the route were not measured. `npm audit --omit=dev` is unchanged in kind (the spike's `fast-xml-parser` advisory via the BIMI code, outside the DKIM path), `dist/hub/dude-hub.cjs` was not rebuilt (the bundle of the test entry, which includes `mailauth`, builds and runs), the full suite, lint gates and `hub:compile` were not run. `systemTxtResolver` itself is not exercised by a spec.

### Milestone 906 (part B) - Cloudflare Email Worker source and the Hub deploy action

(1) **Worker** (`workers/email-worker/src/email-worker.ts`, new top-level `workers/` with its own `tsconfig.json`; its spec runs under `vitest.hub.config.mts`, whose include gained `workers/**/*.spec.ts`; `scripts/ci-changes.mjs` treats `workers/` as outside Android). TypeScript, no imports, no Worker-runtime types as a dependency (a local `EmailMessage`). It reads the raw stream ONCE with a 25 MiB cap (no `tee`: the byte count in `x-dude-raw-size` is the count read; the spike's `FixedLengthStream` is dropped), posts `${HUB_URL}/api/v1/ingest/mail` with the bearer, `message/rfc822`, `x-dude-raw-size`, `x-dude-cf-auth` and the envelope headers (printable ASCII only, omitted when empty), `redirect: 'manual'`, a 20 s `AbortController`. 2xx is done; 413 `setReject`; EVERY other outcome (network error, timeout, 5xx, 401, 403, 429, 3xx and any other 4xx) throws. Deviation from "setReject ONLY for a Hub 413": a message over 25 MiB seen locally is also `setReject` without a call (it can never succeed, Cloudflare already caps it; throwing would retry forever). `ON_FAILURE=forward` with `FORWARD_TO`: a transient failure calls `message.forward` instead of throwing (a failing forward throws; forward mode without `FORWARD_TO` throws; 413 still rejects). Verdict (`cloudflareAuthVerdict`, pure): the FIRST `Authentication-Results` field of the raw header block only, authserv-id (first token, case-insensitive) must be `mx.cloudflare.net`, comments and quoted strings stripped before reading results, exactly one distinct `dmarc=` result in `pass|fail|none`, else `unavailable` (so `temperror`, `policy`, a missing `dmarc` and two disagreeing results are all `unavailable`; the Hub's closed set has no other word).
(2) **Embedding** (`scripts/generate-email-worker.mjs`, in `generate:registry` and in `check-generator-freshness`'s output list, `--check` mode): TypeScript's own `transpileModule` (no bundler), then `export` is stripped from everything but `export default`; the script fails if the module has any other export or an import. Output `apps/hub/src/savesphere/mail/email-worker-source.generated.ts` (`EMAIL_WORKER_SOURCE`, a JSON string, and its SHA-256). `email-worker-source.spec.ts` checks the generated file against a fresh build and loads the string as an ES module (one export, `default.email`).
(3) **Deploy route** `POST /api/v1/savesphere/mail/worker/deploy` (owner plus step-up, `no-store`; `savesphere-mail-worker.schema.ts`, `routes/savesphere-mail-worker.ts`, always registered, 409 `unavailable` without `savesphere.db`). Request `{ apiToken, domain, hubUrl, forwardTo? }`: there is NO `ingestToken` field (the brief's optional field was dropped; the Hub always mints the Worker's token). The token pattern is URL-safe characters, 20 to 128; the domain is lower case with at least two labels; `hubUrl` is checked in the service (https, no credentials, path or query, not `localhost` or a `.local` name, not a private or loopback IP literal, must contain a dot): a failure is a 400 `invalid` that repeats nothing; `forwardTo` is normalised with `normalizeMailAddress`. Response (closed words): `result` of `deployed|email-routing-off|zone-not-found|token-rejected|permission-denied|cloudflare-rate-limited|cloudflare-unavailable|cloudflare-refused|ingest-token-limit`, five `steps` (`zone`, `email-routing`, `worker`, `secret`, `rule`) each `ok|created|updated|failed|skipped`, `rotated`. A Cloudflare failure is a 200 with a result, not an HTTP error. api-client `saveSphereDeployMailWorker` and its parity entry; no route-gating allowlist entry (the generic probes cover it, run and green); web audit label added.
(4) **Order and rotation.** zone, Email Routing check (off stops here: nothing minted or uploaded), mint an `ingest:mail` token labelled `SaveSphere mail Worker` through the existing store (its own `ingest.token-created` audit stays), upload (`main_module: index.js`, `compatibility_date` 2026-11-01, plain-text bindings `HUB_URL` and, only with `forwardTo`, `ON_FAILURE` and `FORWARD_TO`; `keep_bindings: ['secret_text']`, so a re-run without `forwardTo` drops the forward bindings), `PUT .../secrets` `INGEST_TOKEN`, then revoke the live tokens with that exact label (found by label, no new table), then find the rule by a literal `to` matcher (case-insensitive, paged to 10 pages) and `PUT` it or `POST` a new one. A run that fails before the secret revokes the token it minted and keeps the old Worker working; a run that fails after the secret (the rule step) keeps the new token and revokes the old one. Known wart: at exactly 25 live ingest tokens a rotation cannot mint before it revokes, so it answers `ingest-token-limit`.
(5) **Cloudflare client** (`cloudflare-client.ts`, injectable `CloudflareClientFactory`): `fetch` only, base `https://api.cloudflare.com/client/v4` pinned (every dynamic segment `encodeURIComponent`ed, an origin check on each URL, `redirect: 'error'`, 30 s timeout, 1 MiB response cap); the token exists only in the closure and the `Authorization` header; errors are `CloudflareError` of a closed kind with the status and NO Cloudflare text. It does not use the SSRF-safe fetcher (the host is a constant, public name; that fetcher exists for user-supplied URLs). The deploy calls `GET .../email/routing` only to read `enabled`; it never writes it.
(6) **Audit** `savesphere.mail-worker-deployed` (closed list, web label), actor owner, outcome `success` only for `deployed`; detail keys `result`, `steps` (`step:outcome` words), `rotated`, `forward` (audit detail keys may not look like credentials, so no key says token or secret). An unexpected non-Cloudflare error still leaves a `failure` row (`result: internal-error`). No zone id, account id, domain, address or token anywhere.
(7) **Specs run (targeted, all passing):** `email-worker.spec.ts` (14, Worker with fake message, env and fetch: verdict forms and forgeries, headers, the throw-versus-reject matrix, timeout under fake timers, forward mode), `cloudflare-client.spec.ts` and `email-worker-source.spec.ts` (10), `savesphere-mail-worker-routes.spec.ts` (15: owner only, step-up, 409, the happy path with the secret hashed to the minted token, re-run updates not duplicates, forward bindings, email-routing-off stops before upload, zone not found, each Cloudflare kind to its result, failure before and after the secret, hubUrl and body refusals, the API token and secrets absent from every log line, audit row, outbox row and response, the token limit), `savesphere-mail-worker.schema.spec.ts` plus the mail schema and api-client specs (94 across three files), `api-client-parity` and `route-gating` (16), `scripts/ci-changes.spec.mjs`; `tsc` for `apps/hub` and `workers/email-worker`, `eslint` on the new files, `generate-email-worker.mjs --check`.
(8) **No UI.** There is no screen for the deploy or the sender allowlist; Milestone 907's setup UI covers it (no `HubAdminPort` method exists). The owner doc is `docs/savesphere/CAPTURE_AND_IMPORT.md` "save@ mail setup"; `spikes/ss3/mail/RESULTS.md` section 9 records what changed from the spike prototype.
(9) **Not verified / owed.** No live Cloudflare account: the API permission names, whether a rules-read permission is needed, that `keep_bindings` preserves the secret across a re-upload, that the secret can be set on a script whose first version has no secret, that the Worker runs on workerd (Free-plan CPU limits for a 25 MiB message, `FixedLengthStream` is no longer used), the temporary 4xx the sender sees, and a real forwarded message's `Authentication-Results`, remain the owner's live pass (spike section 4). The `workers/` spec uses Node's `Response` and `ReadableStream`, not workerd. `dist/hub/dude-hub.cjs` was not rebuilt (the generated string is part of the bundle at the next `hub:compile`), the full suite, `npm run lint` and `check:generated` were not run (`check-generator-freshness` runs `generate:registry`, which was not run whole); the DKIM side of this directory (part A, another agent) was not touched.


### Milestone 907 (part B) - Settings > SaveSphere > Mail screens

(1) **Architecture copied from M900 part B.** Optional `HubAdminPort` methods `getMailAllowlist`, `setMailAllowlist` (step-up), `getMailSettings` and `deployMailWorker` (step-up), implemented only by the Hub-web adapter through the existing step-up `viaClient` over the api-client's `saveSphereGetMailAllowlist|SetMailAllowlist|GetMailSettings|DeployMailWorker`; no api-client, contract or Hub change. Three components in the existing hand-listed core section `savesphere` (Hub web, owner-gated), each hidden when its port method is absent: `savesphere-mail-status-panel`, `savesphere-mail-allowlist-panel`, `savesphere-mail-setup-panel` (files under `shell/settings/sections/hub/`), over the pure `core/savesphere/savesphere-mail.ts` (labels, counters view, allowlist and form validation, preview and result view models). Settings search keywords gained mail, email, save@, cloudflare.
(2) **Counters.** Accepted, repeats, dropped total, last received and last saved, and one row per closed drop reason with a plain label and a one-line hint (`unparseable` appears once, as a reason row, because the Hub says it equals `dropped.unparseable`); an empty Hub says "No mail has arrived yet". Counts only.
(3) **Allowlist editor.** Draft list, Add, Remove, Discard, Save = replace with step-up (like the extension origins). Input is trimmed and lower-cased with `normalizeMailAllowlistEntry` from the contract itself (so it cannot drift from the Hub), may carry several entries separated by comma, semicolon or whitespace (all or nothing), refuses wildcards, duplicates (also within one paste) and a 201st entry, and keeps the list sorted like the Hub. The banner "No mail is accepted until at least one sender is allowed" shows whenever the SAVED list is empty; emptying the draft of a non-empty list shows a separate warning before Save.
(4) **Setup form and the token.** Domain, Hub address (pre-filled from `location.origin` only when https and publicly named, via `defaultHubUrl`: no localhost, `.local`, single-label or private address), optional forward-to, a `type=password`, `autocomplete=off` token field, the four exact permissions as a list, the Cloudflare-handles-mail disclosure, the one-time "enable Email Routing" step and a note that the token is used once. The token is never in a signal: the panel keeps only `empty|invalid|ok` (to enable the button), reads the input's value at the confirm click, clears the input in the same tick and passes the string only into the port call (the Hub-web adapter's step-up retry reuses that request object). After any outcome, including a cancelled password prompt, it must be pasted again. A spec scans every signal and property of the component, the rendered HTML and text, `localStorage`, `sessionStorage`, the address, the console and every other port call for the token after success, a Hub refusal and a network failure.
(5) **Destructive-Action Contract (the Hub route has no preview, so the two steps are client-side).** Classes `remote-write` and `secret-management` (`MAIL_DEPLOY_CONSEQUENCE_CLASS`, action `savesphere.mail-worker-deploy`). "Review setup" only builds a preview (address, the five things that will be created or updated, the fallback behaviour) and sends nothing; the fields turn read-only so the preview is what is sent; only "Set up save@" in the preview calls the Hub, once (a double click is one call), and "Change details" discards the preview. Boundary spec `savesphere-mail-setup-panel.confirmation-boundary.spec.ts` was added to `coreBoundarySpecs` in `scripts/check-high-consequence-gate.mjs`. No `SECURITY.md` row (a core flow, not a manifest).
(6) **Result.** The five steps (`zone`, `email-routing`, `worker`, `secret`, `rule`) as an ordered checklist with the words Done, Created, Updated, Failed and Not reached (colour plus text, never colour alone), a headline and an instruction per closed result (`email-routing-off` says to enable Email Routing once in the dashboard and run again; `permission-denied` points at the failed step and the permission list), a "revoked and replaced" line when `rotated`, all inside a persistent polite live region. An unknown result or step order from a newer Hub is worded safely, never shown raw.
(7) **Specs run (targeted, `ng test --include`):** `savesphere-mail.spec.ts` (pure: counters, allowlist, form, preview, result), the status, allowlist and setup panel specs and the confirmation-boundary spec (30 tests in the four panel files), plus all `shell/settings` and `core/hub` specs (44 files, 634 tests) passing; `node scripts/check-design-tokens.mjs` 0 violations (one `pl-5` fixed to `pl-4`), eslint on the touched files clean, `tsc -p tsconfig.app.json` clean.
(8) **Not verified / owed.** No browser pass of the layout, the real step-up dialog against the adapter or a real Cloudflare account (the same live pass as part B of 906); the `read-only:` styling of the frozen fields and a password manager's behaviour with `autocomplete=off` are unchecked; the high-consequence gate itself was not run whole. `core/AGENTS.md`/`shell/AGENTS.md` still describe Settings > SaveSphere as "capture tokens and extension origins" (not edited here).

### Milestone 907 (part A) - Gmail connector backend

(1) **Scope and shape.** The Hub can link a Google account with an incremental, read-only `gmail.readonly` consent and poll ONE watched label (default `SaveSphere`) into the mail pipeline of 905 (channel `gmail`). Code: `savesphere/mail/gmail/` (`gmail-oauth.ts`, `gmail-client.ts`, `gmail-store.ts`, `gmail-connector.ts`, `gmail-job.ts`, spec-only `fake-google.ts`), `secrets/mail-google-store.ts`, `server/routes/savesphere-gmail.ts`, contract `savesphere-gmail.schema.ts`, migration 0020. Seven owner routes under `/api/v1/savesphere/mail/connections` (list, `google/consent` start, `google/consent/:pendingId` status, `:id/label`, `:id/enabled`, `:id/poll`, `DELETE :id`) plus the session-less callback `GET /api/v1/savesphere/mail/google/callback`. Consent start, label change and removal need step-up; pause/resume and poll do not. Typed api-client methods and parity entries exist for the seven owner routes (the callback is a browser redirect, like the Drive one). Closed audit events `savesphere.mail-connection-changed` (change words `linked`, `label-changed`, `enabled`, `disabled`, `removed`, `reauthorize-needed`) and `savesphere.mail-connector-polled` (counts, mode, a closed outcome and error); both carry the connection id and counts only. The two web labels were added to `AUDIT_EVENT_LABELS`; no other `apps/web` file was touched and no settings UI was built.
(2) **Read-only by construction.** `gmail-client.ts` has no verb but `GET`; a spec asserts every request to the Gmail host in a first run, an incremental run and a removal is a `GET`. The only non-GET calls are the OAuth code exchange, refresh and the token revoke at `oauth2.googleapis.com`. Removal deletes the stored token, asks Google to revoke it (best effort: `revoked:false` is reported, the connection is removed regardless) and leaves captured notes alone.
(3) **Trust: no sender allowlist and no DKIM for this channel.** The mailbox is the owner's own and the owner chose the label, so the 905 allowlist and the 906 DKIM check (both exist because `save@` accepts mail from anyone) do not apply. The content is still treated as hostile: raw RFC 822 goes through the same parse worker and sanitising converter as every other mail, with the 25 MiB per-message cap and the pool's own limits.
(4) **Deviation: OAuth client.** The owner's EXISTING Google sign-in client is reused (`config.oidc`: client id and redirect origin from `hub.json`, secret `oidc.clientSecret`), so the owner must add `<origin>/api/v1/savesphere/mail/google/callback` to that client's authorised redirect URIs; the list route returns the exact URI and the client state (`ready`, `not-configured`, `not-google`, `secret-missing`). A Hub signing in with another provider cannot link Gmail (409 `unavailable`). The consent is one in-memory authorization at a time (the Drive pattern: hashed single-use state, PKCE S256, 10-minute TTL, cross-site GET exemption only while it waits); `OAuthProvider.completesInline` was added so the callback finishes the whole link itself (exchange, `getProfile`, store the token, record the connection) and keeps no refresh token in memory. Setup warnings are closed codes in the connection view: `testing-status-expiry` (a client in Testing status expires refresh tokens after 7 days), `unverified-app-screen` (until the first successful poll) and `likely-testing-expiry` (a `reauthorize-needed` inside the first 8 days). They disappear once a poll has succeeded more than 8 days after linking.
(5) **Storage.** Secret purpose `savesphere.mail.google` holds ONE JSON map `{v:1, tokens:{<connection id>: <refresh token>}}` (not backed up; `setSecretExpected` marks it so a restore shows `needsReentry` and the connector says `reauthorize-needed`). Migration 0020 (needed: per-connection state does not fit a setting): `mail_connections` (account hash, MASKED `accountHint` such as `o***@example.test` for display, label name and id, `history_id`, resumable `sync_cursor`, state, closed `last_error`, failures, `next_poll_at`, last counts) and `mail_gmail_threads` (Gmail thread ids already captured, pruned to 2000 per connection). Both are in `SAVESPHERE_KEPT_TABLES` (backup classification spec updated); the 0019 spec now pins its 19-migration slice. The data-scope inventory gained one reviewed entry (`mail-google-store.ts`) and was regenerated (23 added lines, one counter). At most 5 connections.
(6) **Poll.** Every 5 minutes (`GMAIL_POLL_INTERVAL_MINUTES`) plus "Poll now" run the same code, single-flight per connection. It refreshes an access token, resolves the label id by name, then: with no `history_id`, takes the mailbox's current `historyId` FIRST, lists labelled messages (`messages.list` by `labelIds`, pages of 25) and captures each message's whole thread; later, reads `history.list` (`labelAdded` for the label, `messageAdded` in a label-carrying or already tracked thread) and moves the stored position record by record; a history 404 becomes a bounded re-sync (the label listing, then every tracked thread, from a resumable cursor) deduplicated by receipt and Message-ID. A thread is `threads.get(minimal)` then `messages.get(raw)` per message (oldest first, drafts skipped), base64url-decoded, handed to `MailCaptureService.captureRaw`. **Deviation from the brief's literal text:** the capture source id is `<account ref>:<Gmail message id>` (account ref = first 32 hex of the account hash), not the account alone, because the idempotency key is derived from `channel:sourceId` and must be per message; the same Message-ID from another source is `seen-again` as before. Replies are not labelled by Gmail, hence the tracked-thread table. A changed label name, or a label whose id changed, starts a new first run.
(7) **Bounds and failures.** Per run: 50 raw messages, 150 calls, 20 pages; a cap ends the run as `partial` (state `partial`, no error) and the next poll continues, never skipping unfinished work (finished messages are skipped by their receipt). Closed errors: `reauthorize-needed` (invalid_grant, 401, missing token or insufficient scope; no backoff, the sweep skips it until the owner links again, audited once as a change), `label-not-found`, `label-is-system`, `api-disabled`, `client-missing`, `secret-unreadable`, `rate-limited`/`unavailable` (429, 5xx, network: state `backoff`, 5 minutes doubling to 60, the sweep honours `next_poll_at`), `internal`. Google's error text is never kept. A message the parser refuses is counted `skipped` and never retried; a crashed worker is a transient `unavailable`.
(8) **Deviation: no `HUB_JOB_IDS` entry (PD-199).** The sweep is the queue kind `mail.poll` in `JOB_KINDS` and `DEFAULT_QUEUE_SCHEDULES` (idempotency key `schedule:mail.poll`, inline, 15-minute timeout), bound after the runtime like `bindLinkFetch`; adding a `HUB_JOB_IDS` entry would have forced a `Record<HubJobId, string>` edit in `apps/web`, which this task may not touch. Its status is visible through the queue, not the Jobs list. Polls are audited only when they captured, skipped or failed something, or the error changed: a quiet five-minute poll writes no row.
(9) **Specs run (targeted).** `gmail-connector.spec.ts` (24: link flow and refusals, relink, first sync, incremental `labelAdded`, whole-thread capture, reply to a tracked thread, replay and same-Message-ID duplicates, expired history, caps, size and draft skips, parser refusal and crash, `invalid_grant`, 401, backoff doubling and sweep timing, label/API/client/secret errors, label change, pause/resume, single-flight, removal and revoke, account limit, no secrets or content in outbox/connection records, quiet-poll audit), `savesphere-gmail-routes.spec.ts` (9: owner-only against device and ingest tokens, 409 without a connector, list/consent/cross-site callback/poll/label/enabled/remove, step-up, no leaks in logs/audit), `mail-google-store.spec.ts` (5), `0020-mail-connections.spec.ts`, `savesphere-gmail.schema.spec.ts` (3), plus the changed `cross-site-get`, `route-gating-allowlist`, `route-gating` (docs table row added to `SECURITY_ARCHITECTURE.md`), `api-client-parity`, `secrets`, `components`, `classification`, `0019`, queue and mail specs. `tsc --noEmit -p apps/hub` clean; contracts and api-client `dist` rebuilt.
(10) **Not verified / owed.** The REAL Gmail live check: the consent screen, the redirect URI registration, the `gmail.readonly` grant, an actual label and thread capture, and the Testing-status 7-day refresh-token expiry (the warning is derived from timestamps, never observed). That the Gmail API is enabled in the owner's Cloud project is detected only by its 403 (`api-disabled`). The real shape of Google's history 404, whether a reply inherits the label (assumed not), whether `threads.get(minimal)` carries `sizeEstimate` (the size skip is best effort; the 25 MiB cap on the decoded body is the hard one) and memory under 50 concurrent-in-sequence raw fetches were not measured. The parse worker is stubbed in the connector and route specs (its own specs cover it). `npm run hub:compile`, the full hub suite, lint, the web `security-settings` spec (needs `ng test`) and the data-scope `--check` of the whole repo were not run. No web UI exists for any of this yet.

### Milestone 908 (part A) - Microsoft Graph connector backend

(1) **Scope and shape.** The Hub can link up to FIVE Microsoft accounts (personal or employer) through delegated, read-only consent, each with its OWN app registration (`client_id`) and authority (`common`, `consumers` or `organizations`), and poll ONE Outlook folder or ONE category per connection into the mail pipeline of 905 (channel `graph-mail`; the brief called it "graph", the real `CAPTURE_CHANNELS` value is `graph-mail`), plus, for work or school accounts that turn it on, the Teams self-chat (channel `teams`). Code: `savesphere/mail/graph/` (`graph-oauth.ts`, `graph-client.ts`, `graph-store.ts`, `graph-connector.ts`, `graph-job.ts`, spec-only `fake-graph.ts`), `secrets/mail-microsoft-store.ts`, migration `0021-mail-graph.ts`, routes `server/routes/savesphere-graph.ts`, contracts `savesphere-graph.schema.ts`, nine typed api-client methods (`saveSphereListGraphConnections`, `saveSphereStartGraphConsent`, `saveSphereGraphConsentStatus`, `saveSphereListGraphFolders`, `saveSphereSetGraphWatch`, `saveSphereSetGraphTeams`, `saveSphereSetGraphEnabled`, `saveSpherePollGraphConnection`, `saveSphereRemoveGraphConnection`). Owner routes under `/api/v1/savesphere/mail/connections/microsoft` (list, `consent` start and `consent/:pendingId` status, `:id/folders`, `:id/watch`, `:id/teams`, `:id/enabled`, `:id/poll`, `DELETE :id`) and the session-less callback `GET /api/v1/savesphere/mail/microsoft/callback`.
(2) **Read-only by construction.** `graph-client.ts` has no verb but `GET` (redirects refused, one host, a same-origin guard on every `nextLink` and stored delta link, bearer token only in the `Authorization` header); a spec asserts every Graph request across link, poll, folder list and removal is a `GET` and that the only POSTs go to the token endpoint. Scopes: `openid offline_access User.Read Notes.Read Mail.Read`, plus `Chat.Read` ONLY when a work consent turns Teams on. A consent that grants anything beyond that read-only set is refused (`scope-refused`) and stores nothing.
(3) **Account kind and Teams.** The kind comes from the id token `tid` (`9188040d-6c67-4c5b-b112-36a304b66dad` = personal, anything else = work). `teams: true` at consent is accepted only with the `organizations` authority (else the closed `teams-not-supported`); turning Teams on later for a personal account is also `teams-not-supported`, and for a work account linked without `Chat.Read` it is `teams-consent-needed` (link again with Teams on). The chat is `GET /me/chats/48:notes`, falling back to a one-on-one chat among the newest 50 whose members are all the owner. Messages are polled newest first by `lastModifiedDateTime gt <high-water mark>` (chat delta is not available to delegated callers), captured oldest first through `CaptureService.capture` (channel `teams`, key `deriveCaptureKey('teams', '<ref>:<message id>')`, so an edited message is a replay and never a second note). The text is the message body with tags stripped and entities decoded, read as Markdown by the capture service. A Teams failure (`teams-chat-not-found`, `teams-forbidden`, `teams-unavailable`) is recorded in `teams_error` and NEVER stops the mail poll.
(4) **Employer tenants.** The consent-start body needs `acknowledgedEmployerPolicy: true` for every authority except `consumers`; otherwise the route answers 400 with reason `employer-policy-unacknowledged` and nothing starts. Captures carry the account `work:<tenant id>` (personal: `personal`) in `source_meta` and the source id `<account ref>:<message id>` (the account ref is the first 32 hex of the account hash). An administrator refusal (AADSTS 65001, 90094, 90095, 53003, 500011, 650051, 65002, at the token endpoint or in the callback's `error_description`) is the closed `admin-consent-required`, and a 403 on the mailbox later is the same state (retry hourly): forwarding or copying into `save@` stays the path.
(5) **Outlook channel.** FOLDER watch (default `inbox`; the owner may pick any folder id from `:id/folders`): per-folder message delta (`/me/mailFolders/{id}/messages/delta`, `Prefer: odata.maxpagesize` and `IdType="ImmutableId"`), the first walk filtered with `receivedDateTime ge <since>`, the stored delta link for later polls, the stored next link to resume a walk that stopped at a cap, and 410 / `syncStateNotFound` as a bounded re-walk (mode `resync`, deduplicated by receipt and Message-ID). When a category is also chosen the delta items are filtered client side (Graph cannot filter a delta by category). CATEGORY-only watch: `GET /me/messages?$filter=lastModifiedDateTime ge <mark> and categories/any(c:c eq '<category>')&$orderby=lastModifiedDateTime asc` with the high-water mark advanced per message. Each message is read as raw MIME (`/me/messages/{id}/$value`) and given to `MailCaptureService.captureRaw`; threads form by References and In-Reply-To there, so a reply joins its thread's note and the same Message-ID by another channel is `seen-again`. Drafts and delta removals are skipped. Nothing in the mailbox is ever modified.
(6) **Storage (deviation from "decide whether to generalise `mail_connections`").** A NEW table `mail_graph_connections` (migration 0021), not a widening of `mail_connections`: 0020 pins `provider IN ('gmail')`, a closed `last_error` list and `label_name NOT NULL` in CHECK constraints of a shipped, backed-up table, and widening a CHECK in SQLite means rebuilding that table, while Graph's columns (authority, client id, tenant, account kind, folder id and name, category, delta link and sync cursor, mail and Teams high-water marks, `chat_scope`, `teams`, `teams_error`, employer acknowledgement) have no Gmail counterpart. The new table has its own closed CHECKs (`folder_id IS NOT NULL OR category IS NOT NULL`, `teams = 0 OR (account_kind = 'work' AND chat_scope = 1)`, bounded link lengths), is listed in `SAVESPHERE_KEPT_TABLES` (a restore keeps it; the secrets are what a restore loses) and the 0020 spec is pinned to `SAVESPHERE_MIGRATIONS.slice(0, 20)`. Secret purpose `savesphere.mail.microsoft` (added to `HUB_SECRET_PURPOSES`) holds ONE JSON map `{v:1, tokens:{<connection id>: <refresh token>}}`, never backed up, marked with `setSecretExpected` so a restore shows `needsReentry` and a poll says `reauthorize-needed`. Microsoft ROTATES the refresh token on use: the new one is written to the store BEFORE the access token is used (a spec makes the fake spend each token, so a missed write fails the next poll). The data-scope inventory has a reviewed entry for the store.
(7) **Poll, bounds and failures.** Every 5 minutes (`GRAPH_POLL_INTERVAL_MINUTES`) plus "Poll now", single-flight per connection. Per run: 50 raw messages, 150 calls, 20 pages, 100 Teams messages; a cap ends the run `partial` and the next poll continues without skipping or duplicating. Closed errors: `reauthorize-needed` (revoked or expired grant, no retry, the sweep skips it until relinked), `admin-consent-required`, `client-rejected` (app registration unknown or not a public client; no retry), `folder-not-found`, `secret-unreadable`, `rate-limited`, `unavailable`, `internal`. 429, 5xx and network errors back off (5 minutes doubling to an hour) after the client's own `Retry-After` handling. `category-not-found` is in the closed list as the brief required but is NEVER produced: a category nothing carries yet is a valid watch, and checking the master category list needs `MailboxSettings.Read`, a scope this connector does not ask for.
(8) **Deviation: shared `mail.poll` sweep and no `HUB_JOB_IDS` entry (PD-199).** The existing `mail.poll` handler now polls Gmail, then Graph (`bindGraph`, an optional `graph` dep), and one provider's failure never keeps the other from running; no job id, queue kind or schedule was added (a spec asserts it). Audit: the two existing events `savesphere.mail-connection-changed` and `savesphere.mail-connector-polled` are reused with `provider: microsoft` in the detail (no new `HUB_AUDIT_EVENTS` entry); connection id, closed words and counts only, never a token, address, subject, message id or tenant. The two `AUDIT_EVENT_LABELS` texts in `security-settings.ts` were reworded provider-neutrally (the one `apps/web` edit).
(9) **Deviations from the brief.** (a) `openid` was added to the scopes: the id token that names the tenant is the only source of the account kind. (b) The OAuth client is public (no secret): the owner's Azure app registration must be a "Mobile and desktop applications" platform with the redirect URI `<public origin>/api/v1/savesphere/mail/microsoft/callback` (the list route returns it); the origin is `oidc.redirectOrigin ?? exposure.proxy.publicOrigin`, and starting a consent without one is a 409 `unavailable`. (c) The category-only watch orders and filters by `lastModifiedDateTime`, not `receivedDateTime`, so a category applied to an OLD message is still captured. (d) Only mail inside the watched folder or category is fetched: unlike Gmail, the rest of a thread outside the watch is not pulled in, so a reply joins its thread only when it lands in the watch. (e) Removal deletes the stored token and the row but cannot revoke at Microsoft (there is no revoke endpoint), so the remove response has no `revoked` field and the owner revokes the grant on their account's app page. (f) The shared OAuth callback gained an additive `error_description` query field and an optional `OAuthProvider.classifyCallbackError` hook so an administrator's refusal can be told apart from a declined consent; Gmail and the backup providers are unchanged. (g) The shared `SAVESPHERE_ERROR_REASONS` list gained `employer-policy-unacknowledged`, `teams-not-supported` and `teams-consent-needed`. (h) "Include existing" is an option: it defaults to yes for a chosen folder or a category and to no for the whole Inbox (a first poll starts from the moment of linking).
(10) **Cross-site and gating.** The callback is the fifth cross-site GET exemption (`requires: 'graph'`, only while a consent waits, extra query parameters `session_state` and `client_info` allowed by name), has an allowlist entry (category `graph`, credential none) and a row in the SECURITY_ARCHITECTURE route table. Every owner route is owner-only (device and ingest tokens refused); step-up guards consent start, watch change, the Teams toggle and removal, not pause/resume or poll.
(11) **Specs run (targeted).** `graph-connector.spec.ts` (33: personal and work link, scopes, employer acknowledgement, admin-consent refusal at the token endpoint and on the callback, Teams refusals, five-account limit, relink, folder delta first run / incremental / 410 resync, Inbox from now, category with folder, category-only watch with an old message, whole-thread capture and replay without duplicates, work source, rotation, caps, Teams capture and edit replay, member-list fallback, `teams-chat-not-found`, `teams-forbidden`, GET-only, leak scan, backoff, revoked grant, admin block, folder not found, secret unreadable, client rejected, management, busy), `graph-client.spec.ts` (8), `graph-oauth.spec.ts` (7), `savesphere-graph-routes.spec.ts` (11: owner only against device and ingest tokens, 409 without a connector, employer acknowledgement, consent and session-less callback, admin refusal, poll, folders, watch, Teams refusal, step-up, removal, leak scan), `savesphere-graph.schema.spec.ts` (3), `mail-poll-handler.spec.ts` (3), `mail-microsoft-store.spec.ts` (3), `0021-mail-graph.spec.ts` (2), plus the specs the wiring changed (api-client-parity, route-gating, route-gating-allowlist, cross-site-get, secrets, classification, 0020 and the other migration specs, components, the Gmail connector and route specs). `npx tsc --noEmit -p apps/hub` and eslint on the touched files are clean; contracts and api-client dist rebuilt. The full suite, the full lint and `hub:compile` were NOT run (per instruction).
(12) **Not verified / owed.** No live Microsoft check has been made. Owed: the real consent and callback on a PERSONAL account and on a WORK account (an app registration of kind "Mobile and desktop applications", the redirect URI registration, `consumers` vs `organizations` vs `common` behaviour); the actual administrator-refusal text and AADSTS codes of a locked-down tenant and what the callback receives; the existence and shape of `48:notes` for delegated `Chat.Read` and the member-list fallback; the live behaviour of `$filter=lastModifiedDateTime ge ... and categories/any(...)` with `$orderby=lastModifiedDateTime asc` on `/me/messages` (Graph restricts filter and orderby combinations, so a fallback may be needed); the exact shape of the delta 410 (`syncStateNotFound`) and of `ImmutableId` ids across a folder move; token rotation timing on a real refresh token; the Teams chat `lastModifiedDateTime gt` filter. The settings panel for Microsoft connections (list, consent, folder picker, Teams toggle, employer acknowledgement) is not built in this part (it is part B).
