# Phase 32-SS3 implementation decisions

Status: **decisions recorded 2026-12-07 (Milestone 889); implementation starts at Milestone 890.** Milestone 889 records the decisions below and changes documentation only. Decisions PD-181 to PD-203 govern the SaveSphere Capture and Inbox work (Milestones 889 to 924):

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

These decisions refine the program decisions PD-053, PD-096, PD-119, PD-126, PD-127, PD-131 to PD-133 and PD-156 ([SaveSphere program decisions](PHASE32SS_PLAN.md), [32-SS2 decisions](PHASE32SS2_PLAN.md)) after owner Q&A on 2026-12-07 and a review of the as-built Hub, web, desktop and Android code. Where they differ, the refinement wins. Milestone 889 amends the program decisions so no stale rationale remains (see [Deviations](#deviations-and-implementation-notes)). The [ROADMAP 32-SS3 entry](ROADMAP.md#phase-32-ss3) sets the scope and exit gate. The Hub keeps a single owner and a single environment (PD-027).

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

**Receipts.** A `capture_receipts` table (key, item, channel, outcome, time) makes a replay return the first answer.

**Routes.** There are three, all calling the same `CaptureService`:

- `POST /api/v1/savesphere/captures` with the owner session, for Hub web;
- the same path with the device credential and the `savesphere` category, for the desktop Agent and Android;
- `POST /api/v1/ingest/captures` with an ingest token holding `ingest:capture`.

**Uploads.** Captured files ride the SS1 resumable uploads.

- `UploadPrincipal` widens from owner-only to `owner | device | ingest`, and an upload is consumable only by the principal that created it.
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

This resolves two rows of the as-built table: the Android share target ("2 MiB in memory, never persisted") and the Android manifest and background work.

**Separate path.** The tool share path keeps its rule unchanged. A share now opens a sheet with **Save to SaveSphere** (the default when the SaveSphere category is on) and **Open in a tool**.

**The SaveSphere path.**

- It adds `ACTION_SEND_MULTIPLE` and broadens the MIME filter to `*/*`, for SaveSphere only.
- It copies every `content:` URI into an app-private **file-based queue** (`savesphere-capture/<key>/envelope.json` plus the files) before the activity finishes, with no size cap beyond free space.
- The queue is file-based rather than SQLite so a Kotlin worker can read it without passing the JS serial gate.

**Capture surfaces.**

- A **capture screen**: text, link, photo through the existing camera, and files through the Photo Picker and the document picker (both need no permission). This is also where attaching files from the phone arrives (the end of PD-174's view-only rule).
- A **home-screen widget** (`AppWidgetProvider`) with Note, Link and Photo actions and a "N waiting" count.
- A **Quick Settings tile** (`TileService`, protected by `BIND_QUICK_SETTINGS_TILE`).
- Both open `dude://savesphere/capture?mode=…`.
- A new config plugin `with-savesphere-capture.cjs` declares the receiver, the service and the filters. `mobile-native-privacy.test.mjs` asserts them exactly.

**Uploads.** An upload is attempted while the capture screen is open. What remains is sent by **one WorkManager one-time job**, with a network constraint and not expedited (so no foreground service), and the next app open also retries. This amends PD-096 for **captures only**; replica sync stays foreground-only.

**The job's authentication (decided by the spike at Milestone 890).** Either a native Kotlin uploader signs the device challenge through the Keystore key in `dude-hub`, or WorkManager starts a headless JS task. If neither works, captures upload on the next foreground and the widget shows the count.

**Binary transport.** `PinnedHubTransport` gains streaming binary bodies, and `src/hub/native.ts` stops refusing `rawBody`. This closes the SS1 "mobile uploads are not wired" note.

**Permission decision (security, recorded here):**

- No new runtime (dangerous) permission.
- The WorkManager library merges the normal permissions `WAKE_LOCK` and `RECEIVE_BOOT_COMPLETED`. They are accepted and added to `allowedPermissions` with the test updated.
- `FOREGROUND_SERVICE` and its typed variants are stripped with `tools:node="remove"`.
- The spike lists the exact merged set from the release manifest; any difference is a recorded deviation.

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

**Placement.** `apps/hub/src/backup/destinations/s3/endpoint-guard.ts` is lifted into a shared `apps/hub/src/net/safe-fetch/` module, and S3 keeps using it. It implements every rule in [CAPTURE_AND_IMPORT § Security](../savesphere/CAPTURE_AND_IMPORT.md).

**Limits.**

- `http` and `https` only, on ports 80 and 443.
- The fetcher resolves DNS itself and refuses if any resolved address is not public (private, loopback, link-local, CGNAT, unique-local, multicast, unspecified, metadata, IPv4-mapped and NAT64 forms, and decimal, octal and hex literals).
- It connects to the checked address.
- At most 5 redirects, each checked again.
- 10 s in total.
- 5 MiB for HTML, 5 MiB per image, 512 KiB per icon.
- No cookies, no credentials and a generic user agent.
- Blocked fetches are audited.

**Jobs.** Fetching runs as queue jobs in the worker pool:

- `capture.fetch-metadata`: OpenGraph, Twitter card and HTML metadata, icon and preview image stored as blobs with role `derived`;
- `capture.readable-text`: for article-like pages, a Readability extraction over a server DOM, sanitized to Markdown text and stored as a **derived artifact** whose passages enter FTS (the item becomes searchable and survives link rot).

Video and social pages get metadata only. No scripts and no full-page HTML are kept.

**`derived_artifacts`.** The table (source SHA-256, processor ID and version, parameter hash, time; idempotent on source, processor and version) arrives in 0016. It is the processing pipeline's base (PD-198).

**Dependencies.** `@mozilla/readability` and a server DOM. The spike chooses between `linkedom` and `jsdom` (smaller is preferred), plus Hub-side DOMPurify.

### PD-191 — "Archive original" uses a `yt-dlp` the owner installs

The per-item toggle on video and social bookmarks runs a `capture.archive-original` job **only when the owner has installed `yt-dlp`** and set its path in Hub settings. DUDE never bundles or downloads it, and it records the detected version.

**Runtime rules.**

- The job runs `yt-dlp` with `--no-config` and never with cookies, sign-in or browser cookie import.
- It runs only for hosts on a closed list of video platforms.
- It writes into a job-owned staging directory under a size cap (default 2 GiB, owner-adjustable) and a 30-minute limit.
- The result is a blob with role `original` (never thinned, PD-130).

**When it can't run.** Without `yt-dlp`, or when the platform refuses, the item states why ("needs yt-dlp", "not available without signing in").

**Threat notes.**

- `yt-dlp` makes its own network connections outside the SSRF fetcher. That is mitigated by the host list and a pre-resolution check, not eliminated.
- The owner is responsible for the platforms' terms.

The documentation says both plainly.

### PD-192 — Mail: a `save@` Cloudflare Email Worker, Gmail, Microsoft Graph and IMAP; one mail pipeline

**One pipeline.** Every mail channel feeds one `MailCaptureService`. `postal-mime` parses the message in the worker pool.

**Threads.** Each message is grouped into its thread by `References` and `In-Reply-To`, and a thread is **one note**:

- a new message appends a section and bumps the inbox;
- the sanitized HTML becomes rich text;
- the raw `.eml` is an `original` attachment, and the mail's attachments become attachments;
- the Message-ID is the dedupe key.

**`save@<domain>`.**

- Cloudflare Email Routing hands the message to a small Worker. Its source lives in the repo and is deployed by a Hub admin action through the Cloudflare API. The owner pastes a scoped API token, which is used once and not stored.
- The Worker posts the raw message to `POST /api/v1/ingest/mail`. It holds an `ingest:mail` token as a Worker secret. This route has its own body limit, 25 MiB, which is Email Routing's maximum.
- While the Hub is unreachable the Worker must make the sender retry. The spike confirms whether a thrown error gives a temporary SMTP failure, because `setReject` is permanent. If not, the Worker forwards to an owner fallback mailbox that the IMAP channel polls.
- The Hub checks the owner's **sender allowlist** and verifies DKIM itself, with SPF and DMARC taken from the Cloudflare authentication results. Anything else is dropped, counted and audited.
- A disclosure states that Cloudflare handles the mail in transit, as it does the Tunnel traffic.

**Gmail.**

- It reuses the owner's own Google OAuth client from SS1, with an incremental `gmail.readonly` consent per linked Google account.
- It polls through the History API every 5 minutes and watches **one label** (default `SaveSphere`). Applying the label captures the whole thread, and later replies in it are added.
- It never modifies the mailbox.
- Setup warns that a client left in Google's "Testing" status expires refresh tokens every 7 days and that an unverified client shows a one-time warning.

**Microsoft Graph.**

- One connector serves personal accounts **and employer tenants**. PD-127 is amended: employer-tenant Graph is first-class in 32-SS3 by the owner's decision.
- Outlook: `Mail.Read` on one folder or category, through delta queries.
- Teams: the self-chat (`Chat.Read`, messages to yourself) is polled as a capture channel.
- Connecting an employer tenant is a deliberate owner action that shows the employer-policy reminder, and its captures carry the source `work:<tenant>`.
- If a tenant needs admin consent and it is refused, the connector says so, and forward or copy stays the path.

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
- Attachments go in `_attachments/`.
- Bookmarks carry their URL in the front matter.
- The vault is never mirrored.

**Outgoing.** The renderer serializes the document to Markdown with the SS2 exporter's `docToMarkdown`, and main writes atomically (temp file, then rename). Echoes are suppressed by the written file's hash.

**Incoming.**

- A three-way `mergeText3` runs over the last written text, the current document's Markdown and the file.
- The renderer applies the result to the Y.Doc as a minimal forward edit that keeps block IDs; the spike proves this.
- Front-matter changes become metadata operations.
- A new `.md` file becomes a new item.

**Deletes and conflicts.**

- A file deleted on disk moves its item to the SaveSphere trash.
- An item trashed in SaveSphere sends its file to the **Windows Recycle Bin**.
- Nothing is ever hard-deleted, and the mirror never touches anything outside its folder.
- An unmergeable change writes `<name> (conflict <device> <time>).md` and never overwrites.

### PD-196 — External-editor round-trip on Windows desktops; Android `ACTION_EDIT` moves out

**Desktop.** **Open in external editor** works as follows:

1. It writes a Markdown copy to a DUDE-owned temporary folder.
2. It opens the copy with `shell.openPath` in the default `.md` application.
3. It watches the copy. Each save comes back as a new version through the same `mergeText3` and forward-edit path as the mirror.
4. The session ends when the item is closed or after 24 hours idle, and the copy is then removed.

**Android.** The `ACTION_EDIT` half of PD-133 moves out of 32-SS3 by a dated PD-140 entry. The ROADMAP scopes the round-trip to Windows desktops, and Android lacks a FileProvider path today.

### PD-197 — The import framework: staged, previewed, committed in batches, idempotent, reported

**Steps.**

1. **Upload**, through resumable uploads or a desktop folder pick that uploads its files.
2. **Parse** in a memory-limited worker job (`import.parse`) into staging tables (0017).
3. **Preview**: counts, a sample, and warnings.
4. **Commit** in batches: at most 500 items per transaction, documents split into 64 KiB transactions.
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
2. **Evernote ENEX.** Streaming XML; ENML is sanitized into rich text; resources become attachments; tags are kept.
3. **OneNote through Graph,** personal and work or school accounts. Notebooks stay notebooks; sections and groups become collections; page HTML becomes rich text; resources become attachments; ink is a source attachment where Graph returns it. Resumable, and unfetched pages are reported.
4. **WhatsApp chat export,** txt or zip. A conversation note per chat, with the locale's date format detected; links become bookmarks and media becomes attachments.
5. **Teams.** The self-chat history through Graph and the personal data export; forwarded mail goes through the mail pipeline.
6. **Instagram JSON archive.** Saved posts become bookmarks; the DM thread with the second account becomes a conversation note, and its reels become bookmarks.
7. **TikTok JSON archive.** Favorites and likes become bookmarks tagged by list; short links are resolved through a throttled fetcher job.
8. **mbox and eml.** Through the mail pipeline, with threads.
9. **Folders of files and Markdown.** Structure becomes collections; front matter goes into tags, title and `source_meta`; wikilinks and relative links become links; referenced files become attachments; names, paths, mtimes and hashes are kept.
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

**Settings keys.** The sender allowlist, connector configuration, the extension-origin allowlist, the `yt-dlp` path and caps, and the fetcher toggles.

**Data scope.** Queued PWA and Android captures are `local-only`. Watched folders, mirror grants and the Work device setting are `device`. Everything on the Hub is `environment`.

### PD-200 — Security suites

The track gates and the exit gate run these suites:

- **Ingest-token suite:** scope isolation, old `ingest:ping` tokens, the cookie-less path, rate limits, the vault and step-up unreachable, extension-origin CORS only for allowlisted origins.
- **SSRF suite:** every address form, DNS rebinding, a redirect to a private address, ports, oversize and slow responses.
- **Mail suite:** allowlist, DKIM and SPF failures, oversize and malformed MIME, HTML sanitization, attachment types.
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
- a real `save@` delivery;
- Gmail and Graph against real accounts;
- the mirror with Obsidian or VS Code on a real desktop.

### PD-202 — As-built constraint resolutions

| As-built constraint | Resolution |
|---|---|
| PD-053: nothing authenticated is stored in the browser | PD-187 amends it for the SaveSphere capture queue: its own database, encrypted, with warn-then-wipe at sign-out |
| The Android share target is in memory, capped at 2 MiB, never persisted | PD-186: a separate SaveSphere path with a file-based queue; the tool path keeps the rule |
| The Android manifest strip list and foreground-only sync (PD-096) | PD-186: the widget, the tile and one capture-only WorkManager job; the normal permissions `WAKE_LOCK` and `RECEIVE_BOOT_COMPLETED` are accepted, `FOREGROUND_SERVICE` is stripped |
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

## Milestone map

Planned at Milestone 889. Gates are marked ⟂ and run roughly every four commits. Work is executed in small chunks by fresh subagents, with gates batched by the orchestrator.

| Milestones | Work |
|---|---|
| 889 | Decisions and docs first. PD-181 to PD-203; the as-built table amended; amendments to PD-053, PD-096, PD-127, PD-131 to PD-133, PD-156 and PD-160; ROADMAP, DECISION_LOG, DELIVERY_HISTORY, CAPTURE_AND_IMPORT, and the stale architecture question removed |
| 890 | **Spike:** Android capture (`SEND_MULTIPLE` durable copy, widget, tile, WorkManager authentication with the app closed, streaming binary transport, the merged manifest permission list) |
| 891 | **Spike:** Hub link and document path (the safe-fetch SSRF matrix, Readability plus `linkedom` or `jsdom` in a worker, `yt-dlp` under the sandbox rules, `markdownToDoc`/`docToMarkdown` round-trip and a minimal-diff apply keeping block IDs) |
| 892 ⟂ | **Spike:** mail and Microsoft (Email Worker deploy and temporary-failure behaviour, `postal-mime` and DKIM in the worker, the Graph self-chat and OneNote on a personal and a work account), and the go/no-go record |
| **Track A** | |
| 893 | `savesphere.db` 0015 (items rebuild: `bookmark`, `inbox_at`, `inbox_reason`, `snoozed_until`, `source_meta`) and 0016 (`capture_receipts`, `capture_events`, `bookmarks`, `derived_artifacts`); backup classification; the PD-156 enum; contracts |
| 894 | `CaptureService`, the Hub-side `markdownToDoc`, dedupe and the URL normalizer, audit events |
| 895 | Capture routes (owner, device, ingest), the widened `UploadPrincipal` and ingest uploads, ingest scopes and rates, api-client, parity, route gating |
| 896 ⟂ | Safe fetcher, metadata and readable-text jobs, derived artifacts into FTS |
| 897 | Archive original (`yt-dlp` settings, job, toggle route, sandbox rules) |
| 898 | Inbox backend (list, filters, triage and bulk, snooze, Needs review folded); desktop replica version 2 and Android migration 3 (type rebuild, inbox fields, bookmarks, capture queue and watch journal on the desktop) |
| 899 | Web: inbox UI, bookmark view, capture page, capture box and Home panels, palette command, drop zones, bookmarklet |
| 900 ⟂ | Web: Hub-only manifest and share target, the `hub-worker.js` POST handler, the encrypted capture queue, the PD-053 sign-out flow, the token-management and extension-origin screens |
| 901 | Desktop: quick-capture window, global hotkey, tray, the `GlobalDropRouter` SaveSphere target, the Agent capture queue with staged files and device uploads |
| 902 | Android: streaming binary transport, file queue, capture screen, SaveSphere share path (`SEND_MULTIPLE`), pickers |
| 903 | Android: widget, Quick Settings tile, config plugin, privacy test, the WorkManager capture job (PD-096 amendment) |
| 904 ⟂ | Track A suites: offline capture and duplicate-free replay per channel, the ingest-token and SSRF suites, an Android Maestro capture flow |
| **Track B** | |
| 905 | Mail pipeline: `postal-mime` in the worker, threads as notes, sanitized body, raw original, the sender allowlist, `/ingest/mail` |
| 906 | Email Worker source, the deploy action, DKIM and SPF checks, temporary failure or fallback mailbox; the mail suite |
| 907 | Gmail connector: incremental consent, secret purposes, label watch through the History API, the poll job, setup UI |
| 908 ⟂ | Microsoft Graph connector: personal and employer tenants, Outlook folder or category, Teams self-chat, policy reminder, the Work device setting |
| 909 | IMAP connector (`imapflow`) |
| 910 | Watched folders: capture mode, sender-check fix, journal and catch-up scan, existing-files preview, globs and size limit, start at login |
| 911 ⟂ | Track B suites: every mail channel's redelivery without duplicates, watched-folder catch-up, the mail security suite |
| **Track C** | |
| 912 | Import framework: 0017 staging, `import_runs`, `import_sources`, parse and commit jobs, preview, commit and report routes, review collection, archive limits |
| 913 | Import and export UI on Hub web (including the SS2 DUDE-format screens), desktop folder import |
| 914 | Importers: Evernote ENEX, Netscape bookmarks, folders and Markdown |
| 915 ⟂ | Importers: mbox and eml, WhatsApp |
| 916 | Importers: Instagram, TikTok (short-link resolution) |
| 917 | Importer: Samsung Notes PDF, plus the text-extraction processors (PD-198) |
| 918 | Importers: OneNote through Graph, Teams (Graph self-chat history and the personal export) |
| 919 ⟂ | Mirror part 1: the standing folder grant (Destructive-Action Contract, confirmation-boundary spec, journal), layout, outgoing writes |
| 920 | Mirror part 2: incoming changes, `mergeText3` forward edits, front matter, deletes to the trash and the Recycle Bin, conflict files, catch-up |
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
- `@dude/savesphere-doc`: `markdownToDoc` and the minimal-diff apply.
- Hub: `apps/hub/src/net/safe-fetch/`, `apps/hub/src/savesphere/capture/`, `…/mail/`, `…/import/<source>/` and `…/processing/`.
- Mail: `workers/email-worker/` holds the Worker source; deployment is through the API, with no wrangler.
- Desktop: `apps/desktop/savesphere-capture/` (window, hotkey, drop), `…/savesphere-mirror/` and the external editor.
- Agent: `apps/device-agent/src/savesphere/` gains the capture queue.
- Android: `apps/mobile/modules/dude-savesphere-capture/` (Kotlin: queue intake, widget, tile, WorkManager) and `apps/mobile/src/savesphere/capture/`.
- Web: `apps/web/src/app/core/savesphere/capture/` and `shell/savesphere/inbox/` and `…/capture/`.

**New dependencies,** each justified against the dependency philosophy at its milestone:

- `postal-mime` for mail parsing;
- `imapflow` for IMAP;
- `@mozilla/readability` with `linkedom` or `jsdom`;
- DOMPurify on the Hub;
- `pdfjs-dist` on the Hub;
- a streaming XML parser for ENEX;
- a zip reader (`fflate` or similar);
- a DKIM verifier (the spike chooses);
- `androidx.work` on Android.

No new runtime Android permission.

**Tests.**

- Vitest for the envelope, normalizer, dedupe, queue state machine, `markdownToDoc` round-trip and minimal-diff apply, mail threading, every importer parser on fixtures, and `mergeText3` mirror cases.
- Hub specs for every route contract, plus the SSRF, ingest-token, mail and hostile-archive suites.
- Route gating, api-client parity and backup classification for 0015 to 0017.
- `test:high-consequence` boundary specs for the mirror grant and revoke.
- `e2e/hub` for the web queue offline and replay.
- Electron specs for the watcher catch-up and the mirror.
- Pure-node mobile tests, `check:mobile` and the privacy test, plus Maestro capture flows (device runs owed).

## SS3 as-built summary

Filled in at Milestone 924 from the per-milestone entries and the code.

## Deviations and implementation notes

Per-milestone entries are added here as the milestones land, newest at the bottom, in the SS2 format.

### Milestone 889 — decisions and docs

Documentation only. No code, generated file or gate was touched. This milestone records PD-181 to PD-203 and amends the program documents where they would otherwise state something these decisions replace. Files amended:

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

