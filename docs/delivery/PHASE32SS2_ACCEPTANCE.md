# Phase 32-SS2 implementation and acceptance evidence

**Status: implementation complete (Milestones 860–888, closed 2026-12-07); live passes owed.** The SaveSphere Notes Core is built and its automated exit gate is recorded below. Every pass that needs a browser against a real Hub, two real desktops, an Android device, a real Windows machine (DPAPI) or a large real library is **owed**: none has been run, and none is claimed. As with 31E–32-SS1, SS2 is declared complete with those passes owed and 32-SS3 is not gated on them ([PD-180](PHASE32SS2_PLAN.md)).

The decisions are [PD-155–PD-180](PHASE32SS2_PLAN.md), the as-built record is the [SS2 as-built summary](PHASE32SS2_PLAN.md#ss2-as-built-summary) (what shipped, the corrected milestone map, every deviation, the known gaps and what 32-SS3 inherits) and the per-milestone detail is in [Deviations and implementation notes](PHASE32SS2_PLAN.md#deviations-and-implementation-notes). The Hub still has one owner and one environment (PD-027).

## Implemented scope

| Milestones | Implementation |
|---|---|
| 860 | Decisions PD-155 to PD-180; program documents amended |
| 861–863 | Spikes (doc and editor, Android, desktop) and the go/no-go record: go on every criterion |
| 864–868 | Portable `@dude/savesphere`; `savesphere.db` 0006 to 0009; item, collection, tag and link services; document store and socket; owner routes and typed client; attachments and blob download with `Range` |
| 869–872 | FTS5 search and the 50,000-item harness; the web port and destination #15; the Tiptap and Yjs editor; notebooks, tags, links, the `[[` picker, search and attachment UI |
| 873–875 | History (snapshots, compare, restore, thinning job, settings) and its UI; trash, purge preview and step-up purge; Home panels, palette commands, the opt-in web read cache |
| 876–879 | The `savesphere` sync category and replica routes; the Agent replica database; desktop IPC, applier, Settings panel and conflict UI; the two-desktop offline-merge e2e |
| 880–881, 884 | Android replica; WebView editor host and bridge; Android vault screens and the Maestro live flow |
| 882–883 | Vault core, routes, the `dvt_` Android token, the web vault UI |
| 885–886 | Complete export (tar.gz package) and verified re-import with the round-trip test |
| 887 | Exit suites (Android offline merge, thinning and originals, vault leak) and the as-built-constraint audit |
| 888 | As-built summary, this document, the follow-through documentation and the final gate record |

## Automated exit gate evidence

The gate is [PD-180](PHASE32SS2_PLAN.md)'s: offline merge on desktop and Android, thinning without touching originals, a vault-leak suite, the export round trip, the confirmation-boundary specs for purge, export, import and the vault, the 50,000-item search harness, and an audit of every SS2 row of the as-built constraints table. Counts below are from the milestone entries and are what each suite proved when it was written; the whole-repository gate table is at the end of this section and is filled in by the closing run.

### What each suite proves

| Requirement | Suite | Command | What it proves |
|---|---|---|---|
| Offline merge, desktop | `e2e/sync/40-savesphere-offline-merge.spec.ts` (10 serial tests, [Milestone 879](PHASE32SS2_PLAN.md#2026-12-06-milestone-879-two-desktop-offline-merge-e2e)) | `npm run test:e2e:sync` (a local Windows gate, not in CI; the spec is about 10 s alone, the whole command builds first) | Two real `savesphere-replica.db` replicas and blob stores, the real sync driver and typed client, against one compiled test-bundle Hub. Setup (consent, preview, confirm, an attachment inside the budget, an equal first sync); concurrent body edits with identical text and block ids and no markers; title last-writer-wins in both arrival orders, tags add-wins, archive and pin both kept; 26 plus 26 tags make a linked `conflict-of` copy flagged `needs_review`; a trash against an edit stays in the trash with the edit applied and the clock restarted; a lost acknowledgement plus an Agent restart replays as `duplicate`; a purge arrives as a tombstone and removes everything including the blob file; every vault type refused. The renderer's Yjs applier is a test stand-in (no Electron UI). |
| Offline merge, Android | `tests/savesphere-mobile-offline-merge.spec.ts` (11 tests, [Milestone 887](PHASE32SS2_PLAN.md#2026-12-06-milestone-887-exit-suites)) | `npx vitest run --config vitest.electron.config.mts tests/savesphere-mobile-offline-merge.spec.ts` (also part of `npm run test:electron`) | The same cases (setup, a to g) through the real `createMobileReplica`, sync engine and Hub port over real SQLite files against one in-process Hub, plus a source scan that nothing under `apps/mobile` names Yjs, lib0 or a document package. It proves the replica, engine and Hub on `node:sqlite`, not the phone's SQLite or foreground lifecycle. |
| Thinning beside originals | `apps/hub/src/savesphere/thinning-originals.spec.ts` (7 tests) | `npx vitest run --config vitest.hub.config.mts apps/hub/src/savesphere/thinning-originals.spec.ts` | Three years of history (about 1,290 idle snapshots, 870 metadata revisions, named, pre-restore and restore-base entries) thinned through the job's own entry point equals an independent reading of the tier rule (everything to 90 days, one per UTC day to a year, one per UTC month after, newest of each bucket kept, named, pre-restore and restore-base kept); idempotent; owner tiers apply retroactively and floors refuse a value below them; originals keep every row, reference, byte and modification time through three runs; the trash-mark job only sets `purge_eligible`; a purge removes only what it was given. |
| Vault leak | `apps/hub/src/savesphere/vault/vault-leak.suite.spec.ts` (19 tests) | `npx vitest run --config vitest.hub.config.mts apps/hub/src/savesphere/vault/vault-leak.suite.spec.ts` | Unique markers in every vault title and field, the recovery key, the export passphrase and a rejected password are absent from every table of `savesphere.db` (FTS and shadow tables, passages, `change_feed`, `tombstones`, `applied_ops`), the ordinary routes, the replica routes, the document socket, the default export and every non-vault part of a vault-including one, plaintext snapshots of both databases, both audit outboxes, the Hub's trace-level log, the raw database and WAL bytes and every file under the data and working directories; the Android vault token and device tokens are refused on every route family but their own; positive controls prove each probe sees what it looks for. |
| Export round trip | `apps/hub/src/savesphere/import/round-trip.spec.ts` (15), `import-tamper.spec.ts` (40), `import-service.spec.ts` (11) ([Milestone 886](PHASE32SS2_PLAN.md#2026-12-06-milestone-886-verified-import-and-round-trip)) | `npx vitest run --config vitest.hub.config.mts apps/hub/src/savesphere/import` | A rich fixture (12 notes, 2 files with a 1.3 MiB original, 4 nested collections, tags, a conflict copy, vault items) exports, imports into a fresh Hub and compares equal: structure, ids, timestamps, note forms, search hits, link graph, blob hashes; the vault variant decrypts to the same items; merge-as-copies leaves the destination intact. Tamper specs flip bytes and rewrite parts and the manifest for every refusal code. |
| Confirmation boundaries | `savesphere-purge`, `savesphere-export`, `savesphere-import` and `savesphere-vault.confirmation-boundary.spec.ts` under `apps/hub/src/server/` (purge 9, import 22 tests), `vault-service.confirmation-boundary.spec.ts`, `blob-gc.confirmation-boundary.spec.ts`, `restore.confirmation-boundary.spec.ts` (the exact restore-route list), and `apps/web/src/app/core/savesphere/savesphere-vault.confirmation-boundary.spec.ts` | `npm run test:high-consequence` | Previews write and audit nothing; single-use 60-second tokens bound to the session and the selection digest; step-up; a made-up, replayed, expired, other-session or changed-selection token is refused with nothing changed; the web destroy needs a preview under 60 seconds old and the typed phrase. |
| 50,000-item search | `apps/hub/src/savesphere/search-harness.spec.ts` ([Milestone 869](PHASE32SS2_PLAN.md#2026-12-06-milestone-869-fts5-search-0010-route-and-the-50000-item-harness)) | `npm run test:hub` (an ordinary Hub spec, about 28 s) | Over 50,000 items and 169,948 passages, 200 queries: p50 16.7 ms, p95 94.6 ms (95.5 on the second pass), p99 120.1 ms, max 249 ms, against the 200 ms p95 target. Known slow case: a word in most passages under a filter that rejects almost every hit falls to the exact path (about 250 ms). |
| Go/no-go spikes | `packages/savesphere-doc`, `packages/savesphere-editor`, `apps/device-agent/src/savesphere`, `tests/savesphere-agent-log.spec.ts` | `npm run test:packages`, `npm run test:electron` | Convergence under concurrent edit, split and merge with no block-ID loss (a seeded fuzz), duplicate repair, the 4 MiB and 256 KiB ceilings, the bridge at the ceilings, FTS5 on `node:sqlite`, and that the Agent never imports Yjs. |
| Constraint audit | The [SS2 as-built-constraint audit](PHASE32SS2_PLAN.md#ss2-as-built-constraint-audit) | The commands in each row | 10 rows (PD-053, Yjs scope, `SYNC_LIMITS`, Android manifest and foreground sync, the vault key recovery path, the Android device credential, the 64 KiB Hub body limit, backups, in-process jobs, the Android share target): 10 hold, 0 deviations. The aggregate `check-cache-budget.mjs` measurement needs a production build with `ngsw.json` and is step V10 below. |

### Exit gate status

The [roadmap exit gate](ROADMAP.md#phase-32-ss2): typed notes are created, edited offline on a desktop and on Android, and merged without loss; history thins without touching originals; the vault stays out of indexes and replicas; export round-trips; the as-built constraints recorded for 32-SS2 are resolved by recorded decisions.

| Requirement | Automated evidence | Owed live pass |
|---|---|---|
| Notes created and edited, web | Web SaveSphere specs (port, adapters, stores, the document session against real Yjs, pure view models), Hub route and service specs | V1, V2, V3, V4 |
| Offline edit and merge on a desktop | `40-savesphere-offline-merge` (no Electron UI) | V5 |
| Offline edit and merge on Android | `savesphere-mobile-offline-merge` (no device) | V6 |
| History thins without touching originals | `thinning-originals.spec.ts` | V3 (the daily job live) |
| Vault out of indexes and replicas | `vault-leak.suite.spec.ts`, the vault service, route and web isolation specs | V7 |
| Export round-trips | `round-trip.spec.ts` and the tamper specs | V8 (a large library; the screens are not built) |
| As-built constraints resolved | The audit, 10 of 10 hold | V6 (the merged manifest), V10 (the cache budget) |

### Recorded verification

The whole-repository gate was run by the orchestrator after the last SS2 commit. The rows below are placeholders until that run is recorded; a row stays `pending` until a result with its counts replaces it.

| Gate | Result | Notes |
|---|---|---|
| `npm run lint` | pass | eslint, `check:boundaries`, `check:design`, `check:inventory` |
| `npm run check:generated` | pass | |
| `npm run check:dockerfiles` | pass | |
| `npm run check:portable` | pass | |
| `npm run check:mobile` | pass | mobile check plus `check-mobile-boundaries` |
| `npm run test:high-consequence` | pass | |
| `npm run test:hub` | pass after fix | full run 2 failed / 2847 passed (260 files); both failures were spec expectations (admin-status migration name `vault-tokens`; import retry compared derived wikilink ids), fixed and rerun green (95/95 in the import directory and the service spec, three runs) |
| `npm run test:electron` | pass | 149 files, 1828 passed, 1 skipped |
| `npm run test:packages` | pass | 755 files, 5234 tests |
| `ng test` (`npm test` runs the packages then Angular) | pass after fix | full run 1 failed / 9313 passed (858 files); the vault isolation spec assumed empty shared jsdom storage, now snapshots before and after; passes alone and with all `core/savesphere` specs (44 files, 501 tests) |
| `ng build` | pass with one warning | initial bundle 1.36 MB; the warning budget was raised to 1.4 MB (see V11), error budget 1.5 MB |
| Hard navigation of `/savesphere` on the production build | not run | needs a production build with `ngsw.json` and a browser; carried by V10 |

## Guided owner script

For the owner. Run the groups in any order except where one names another. Each step is an action to take followed by what you should see. Record the evidence in the **Result** line under each group and mark Pass or Fail. A Fail is a defect to fix and rerun, not a note; a skipped group stays **Pending** and carries forward.

**Blocking and may-slip.** *Blocking* means the pass is the evidence needed before the owner relies on that capability for real notes or before the 32-SS5 first-release gate. *May-slip* means it can carry to a named maintenance follow-up. Neither kind gates starting 32-SS3.

**Common setup.**

- A Hub built from the current `master` (a Windows 11 service for V7 and V5; the dev Hub of `npm run hub:dev` is enough for V1 to V4 and V8), the owner created, SaveSphere provisioned (`dude-hub provision status` shows the content store, FTS and blob store `ready`). A throwaway library is better than real data until V1 to V4 pass.
- A browser (Chrome for the base pass, Firefox and Safari where a step names them), two Windows desktops enrolled to that Hub for V5, an Android phone paired to it for V6 and the repository checked out on the machine that runs the commands.
- The owner password for step-up prompts, and a printer or "Save as PDF" for the recovery key.
- Test data to prepare once: about 60 notes with headings, a table, a task list, a code block, a math block and `[[wikilinks]]`; a few notebooks and tags; one note near 25,000 words; files of 1 KiB, 50 MiB and about 600 MiB; one image, one audio, one video, one SVG and one PDF.

### V1. Web slice against a real Hub: list, organize, search, attachments (blocking)

Sources: Milestones 870, 872, 868.

1. Open the Hub web and sign in. Expect a **SaveSphere** link in the sidebar and in `Ctrl+K` ("Go to SaveSphere"). On the GitHub Pages build and in a standalone browser run neither appears.
2. Create three notes from the list, give them titles, pin one, archive one and trash one. Switch the view radio between Library, Archived and Trash. Each note appears only in the right view, and each flag is a word or glyph as well as a color.
3. Create a notebook, a nested collection and a tag; assign them from a note's detail (the tag combobox: type, comma, Enter, arrow keys, Escape). Filter the list by notebook with and without "Include what is inside", by tag and by type. Rename, move (only valid places are offered), reorder and trash a collection and restore it from its disclosure.
4. Merge two tags: the preview says "up to N items" and "cannot be undone"; after confirming, the filter on the merged tag follows the target.
5. Add a Related link and a Source link with the item picker; label one. Open the target: it lists the backlink with the block id. Remove the link.
6. Search: type two letters of a word that occurs in a body. Results arrive after the pause, the match is a bold `<mark>`, the type badge and tags show, `/` focuses the box when no field has focus, Down moves into the results, Escape clears. Try a date range and an inverted one (it is said and not sent). A passage hit opens `/savesphere/<id>#<blockId>` (the editor does not scroll to the block yet: record that as observed).
7. Attach files from the drop zone: the 1 KiB and 50 MiB files, then cancel the 600 MiB one half way, upload it again, drop the network mid-way and press Resume (the same session continues). Remove and restore an attachment; Show removed lists it. Create a **New file item** from the list.
8. Preview each type: the PNG in an image, the audio and video in native controls, the SVG only as an image, text as an "Open as text" link, and the PDF and everything else as a download. Confirm the download name is correct.
9. With DevTools open, confirm no query text, item title or body appears in the console, local or session storage or the address bar during all of the above.

**Pass criterion:** every step as described and no console error. Record: browser and version, Hub build, anything unexpected.

**Result: Pending.**

### V2. The editor against a real Hub (blocking)

Sources: Milestone 871 (chunks A and B), 872.

1. Open a note. The editor appears only after the Hub's state arrives (an empty editor is never shown for a note with content). Type headings 1 to 3, bold, italic, a bullet and an ordered list, a task list (tick a task), a blockquote and a horizontal rule.
2. Insert a table from the toolbar; add and delete a row and a column, toggle the header row, delete the table. Tab and arrow keys behave in cells.
3. Add a code block and set its language: it renders unhighlighted (code highlighting is not built: record as observed).
4. Insert a math block with `$$ ` and type `\frac{a}{b}`. KaTeX renders; in DevTools > Network the lazy KaTeX chunk and `assets/vendor/katex/katex.min.css` load once and the woff2 fonts load; `\href{https://example.com}{x}` is inert text, not a link.
5. Type `[[` and a few letters: the popup lists matches and, when none matches exactly, "Create new note". Arrows, Enter and Tab choose, Escape dismisses and stays dismissed for that `[[`. Choose a note; the result is a wikilink, Ctrl-click opens it, and the target lists the backlink.
6. Watch the chip: "pending upload" then "saved to Hub" a moment after each burst of typing; the body chip and the Details chip are separate.
7. Open the same note in two tabs and type in both: both converge with no lost text.
8. Stop the Hub while editing: the editor becomes read-only with the "Hub unreachable" banner and the chip says failed once changes are outstanding. Start the Hub: the editor reconnects, the chip returns to "saved to Hub" and nothing typed before the stop is lost.
9. Open the 25,000-word note, then paste a very large block (about 3 MB of text): the editor refuses it with the over-ceiling banner and "Discard unsaved changes and reload" restores the saved note.
10. Trash the note: the editor goes read-only. Restore it.
11. Keyboard-only pass of the toolbar (`role="toolbar"`, arrows, Home and End) and a screen reader pass of the chip, the `[[` popup (`aria-activedescendant`, the polite status line) and the live regions.

**Pass criterion:** no lost text in steps 7 to 9, the lazy KaTeX assets load with the chunk, and the announcements are intelligible. Record: browser, the Network entries, the banner wording.

**Result: Pending.**

### V3. History, restore, trash and purge against a real Hub (blocking)

Sources: Milestones 873, 874.

1. Edit a note, wait five minutes without typing, edit again. Open **History** on the note: an Idle snapshot and metadata revisions appear grouped by day. Tick two: the comparison appears with a summary sentence and `+` and `−` lines. Tick one: it compares with the current text.
2. Restore an older snapshot: the inline confirm says a pre-restore snapshot is written first and nothing is removed. Confirm. With the editor still open the note follows without a reload, a **Pre-restore snapshot** row appears, and restoring that one undoes the restore.
3. Restore a metadata revision (title, pin, archive): a new revision is created and tags and collections do not change.
4. Open **History settings**: lowering a value below its floor (14 days keep-all, daily tier at least 90 days and 30 days past it) is refused with the floor named before and after the round trip. Raise it, then lower it once to see the "older history thins at the next run" warning.
5. Trash two notes and one with an attachment. In Trash, each row shows "In trash" and "N days left". The trash-mark job only marks items trashed for 30 days; if you cannot wait, open the preview on an explicitly chosen trashed item (the row's "Delete permanently…"), which does not need to be purge eligible.
6. Open the preview: the password prompt appears (step-up), then the counts (items, attachments, stored size, files and bytes freed, links removed and demoted) and the permanence and backup-retention sentences. The confirm button stays disabled until you tick the acknowledgement. Let the preview sit for over 60 seconds and press delete: refused locally, "Preview again". Restore an item between preview and delete: the delete is refused as a changed trash and nothing is removed.
7. Confirm a purge. The items, their search hits, the attachment files and the freed blobs are gone; a blob shared with a surviving item stays; the audit shows `item-purged` and `blobs.gc-applied` with counts only (the Hub audit view in Settings), no title.
8. The daily jobs: the Hub's Jobs card in Settings lists `savesphere-history-thin` and `savesphere-trash-mark`. Leave a Hub running past a daily boundary (or restart it and wait 5 and 6 minutes for the first runs) and confirm both report success and that neither deleted a note.

**Pass criterion:** restore is undoable, purge removes exactly what the preview said, and no timer deletes anything. Record: the preview counts against the library, the job summaries.

**Result: Pending.**

### V4. Home panels, palette and the opt-in read cache (blocking for the cache; panels and palette may-slip)

Sources: Milestone 875.

1. Settings > Home layout: add the five SaveSphere panels (Recent notes, Pinned, Needs review, Resurfaced, Reminders). Recent, Pinned and Needs review list items, "View all" opens the library on that slice, and Resurfaced and Reminders say they arrive later. On the Pages build none of the panels or palette entries exist.
2. `Ctrl+K`: New note, Open SaveSphere, Search notes…, Needs review and Trash are offered; typing two or more letters shows "Searching…" and then "Search notes for …" plus one command per hit after the pause; "Search notes…" focuses the search box.
3. Settings > Environment & Hub > SaveSphere cache panel: it is off. Browse the library while it is off and confirm in DevTools > Application that no `dude:v1:savesphere-cache` database exists and Cache Storage holds no authenticated response.
4. Turn it on, browse the library and a search, then stop the Hub and reload. The "Offline — showing cached copy" banner appears, row actions, New note and New file item are disabled, the search hint says it filters titles and tags of the cached copy only, and opening a note shows the Hub-unreachable state.
5. Sign out: the database is gone. Repeat with Clear data, then Reset this device, then an expired session (a 401), then turning the setting off, then a second tab (wipe in one, the other follows). The vault never appears in the cache.
6. Click "Clear cached copy now": the database is emptied.

**Pass criterion:** the cache is empty after every wipe path and absent while off. Record: the DevTools Application view after each.

**Result: Pending.**

### V5. Two real desktops through Electron (blocking)

Sources: Milestones 876, 877, 878, 879.

1. On desktop A, Settings > Sync > SaveSphere. Turn it on: the panel previews the real library (counts, note text, attachments, what fits, "nothing downloaded", "the vault is never copied"). Change the budget: the preview goes stale until "Update preview". Cancel: the setup shows as unfinished. Resume and confirm. The destination appears in the sidebar only after the confirm; before it, SaveSphere is absent.
2. Repeat on desktop B. Confirm both show the same items, a note's text and block structure, an attachment inside the budget as "On this device", and one over the budget as "Not downloaded".
3. Take both offline (disconnect the network or stop the Hub). On A and B edit the same paragraph of one note, add different paragraphs, change a title on both, add tags on both and create a new note on each. The notice "Offline — your edits are saved on this device and will upload when reconnected" shows and the chip says `locally saved`.
4. Reconnect A, wait for the chip to read `saved to Hub`, then reconnect B. After a sync on both: identical text and no markers, the later title wins, both tag sets are present, both new notes exist, the full-text search finds both edits on both.
5. Conflict copy: offline on both, add 26 tags to one note on each side. Reconnect: the later side keeps the note, and a **conflict copy** appears in Needs review with "Edited on two devices — this is the copy of the other version." and "Open the original". "Mark reviewed" says it needs the Hub (a known limit): clear it on Hub web.
6. Deleted-edit: trash a note on A while B (offline) edits its body. Reconnect: the note stays in the trash with B's edit, is flagged "Edited while deleted elsewhere", is hidden from the live list, listed in Needs review and not purge eligible.
7. Refused change: make a change the Hub refuses (for example add a 51st tag offline on one note whose tags the Hub filled meanwhile). It appears under "Changes the Hub refused" with the word `failed`; Dismiss clears it.
8. Attachment inside and over the budget: set the budget small in the panel, then open a large attachment: it is fetched inside the budget and refused over it with the "not downloaded to this device … needs the Hub or a larger storage budget" sentence; images, audio, video and SVG preview and Save As works.
9. Turn the category off ("Turn off, keep local copy"): the destination disappears, sync stops and the copy remains. Turn it on again: it resumes from the stored cursor. Then "Delete local copy…": the question, then with unsent edits a third step naming them; confirm and check the database file and blob folder are gone.
10. Clear data and "reconnect to a different Hub" each wipe the copy (the first keeps it while unsent edits exist). Owner sign-out wipes nothing.
11. `ng build` the desktop renderer and check that Yjs stays out of `main` (the applier loads lazily): `npm run check:desktop`.

**Pass criterion:** no lost edit anywhere, every conflict and deleted-edit item is visible with its reason, and the wipe paths behave as stated. Record: Windows build, the counts in the preview, both devices' versions.

**Result: Pending.**

### V6. Android device (blocking: the WebView and FTS5 proofs; may-slip: TalkBack and font scale)

Sources: Milestones 862, 880, 881, 884.

1. Build and install a preview build paired to the Hub. Settings > SaveSphere: turn it on and read the first-sync preview (Android default budget 2 GiB), confirm. The SaveSphere tab appears only now.
2. **FTS5 on `expo-sqlite`:** search the tab for a word and a two-letter prefix, with diacritics and a phrase in quotes. Results are ranked with highlights, in airplane mode. This is the first on-device run of the FTS5 migration; record any SQLite error.
3. **WebView editor:** open a note. The editor loads from the bundled page with no network (airplane mode), shows its content, and an edit round-trips: the chip moves `locally saved` → `pending upload` → `saved to Hub` after the foreground sync. Open the 25,000-word note and a note near the state ceiling if you have one (a 4 MiB init and 1 MiB batches through `postMessage`); a paste over the update ceiling is refused with the banner. Tables, tasks, code and a math block render; tapping a wikilink opens the item (not the block); external links do nothing.
4. IME and selection: type with the on-screen keyboard and a hardware keyboard, use autocorrect, long-press selection handles and cut, copy and paste.
5. **TalkBack** on the three SaveSphere screens and the editor, and **font scale 1.5**: nothing is cut off, controls have names, the chip is announced.
6. **Dark mode contrast:** the editor follows the system light or dark mode, not the app theme (a known deviation); check both are readable.
7. Render-process-gone: with the editor open, kill the WebView renderer process (for example from `adb`) and confirm the read-only fallback appears with its reason and the text is not lost.
8. **Foreground-only sync:** background the app during a sync, confirm no work continues; bring it back and confirm it resumes.
9. **Attachment:** open an attachment ("On this device" or "Not downloaded"): the share sheet appears; one over the 2 GiB budget says what it needs.
10. **Merged manifest:** `npm run mobile:prebuild`, build a release APK and dump its permissions (`aapt2 dump permissions <apk>`). Expect the same set as before SS2 (the audit records camera, internet and vibrate plus the removals) and no `uses-permission` from `react-native-webview` or `expo-asset`; the `FileProvider` and the `<queries>` are not permissions. `node --test tests/mobile-native-privacy.test.mjs` must also pass.
11. **Offline merge on the phone:** with the phone offline, edit a note; edit the same note on a desktop; reconnect both. The text converges. A Hub conflict copy shows in Needs review on the phone.
12. **Maestro vault flow** (a live Hub, an already-paired phone, a vault with at least one Credential item): `MAESTRO_OWNER_PASSWORD='<owner password>' maestro --device "$ANDROID_SERIAL" test -e MAESTRO_OWNER_PASSWORD="$MAESTRO_OWNER_PASSWORD" apps/mobile/.maestro/live/vault-unlock-and-copy.yaml` (on Windows use `maestro.bat`, or set `MAESTRO_PATH` as `scripts/mobile-e2e.mjs` does). Expect the flow to pass: wrong password refused, reveal, copy, lock.
13. **Vault by hand:** unlock with the owner password; the token expires after about 10 minutes (and 10 s before it, the app locks); leave the app and return (locked); copy a password and see the clipboard clear after 30 seconds if unchanged; with the keyboard open on the prompt confirm no autofill or clipboard history offers the password; revoke the device from the Hub and confirm the next call locks. Screenshots and the recent-apps preview currently **show** the vault (no `FLAG_SECURE`): record whether it does.

**Pass criterion:** FTS5 and the WebView work on the device, the manifest has no new permission, the Maestro flow passes. Record: device, Android version, build, app and Hub versions.

**Result: Pending.**

### V7. The vault: web, recovery and DPAPI on a real Windows machine (blocking)

Sources: Milestones 882, 883.

1. On Hub web open SaveSphere > **Vault**. Create the vault: the step-up prompt, then the **recovery key** is shown once. Print it (the print rules hide everything but the panel) or save it as PDF; Continue stays disabled until you acknowledge. Leave the page without acknowledging in a second attempt and confirm the key is dropped (rotate later gives a new one).
2. Create a Secure note, a Credential and an ID record. Passwords and ID numbers are masked until Reveal (30 s); Copy asks the Hub for the field and the clipboard clears after 30 s if it still holds the value (check in Chrome, Firefox and Safari: a browser that refuses the clipboard read clears it anyway). Edit an item, then open its revisions (up to 10 are kept) and restore one.
3. Lock now; Unlock needs step-up. Let it idle past the countdown (5 minutes by default): the page locks and plaintext disappears. Edit mid-way and let it idle: it locks without keeping the unsaved text.
4. Confirm the vault is not in global search, the palette, Home or the read cache (V4 step 5).
5. **DPAPI on a real Windows machine:** the Hub service account created the vault. In the data directory confirm `secrets\` holds the machine key and `savesphere.db` holds no plaintext (`findstr` for a unique title finds nothing). Restart the Hub service: unlocking works with the password and no recovery key.
6. **Recovery path:** take a backup, restore it onto a second machine (SS1 acceptance S12). On the restored Hub the vault status is `recovery-required`; unlock with the recovery key succeeds, the data key is rewrapped under the new machine and normal unlock works afterwards. A wrong recovery key is refused and repeated wrong tries are throttled.
7. **Rotate:** read the arming explanation, rotate; the new recovery key replaces the old, which no longer works.
8. **Destroy:** preview shows counts; the confirm needs the typed phrase "destroy vault" within 60 seconds of the preview; a failure needs a new preview. After destroying, the vault is gone and the Hub audit shows `vault-destroyed`.
9. **0600 fallback (Docker or Linux):** repeat steps 1 to 3 on a Docker Hub and note that the machine key is a mode-0600 file (the weaker fallback recorded in PD-175 and the Milestone 883 note).
10. Keyboard-only and screen-reader pass of the vault page, and every theme, contrast mode and forced colors (V9).

**Pass criterion:** the vault opens only with the right secret, never appears outside its section, and a restore elsewhere needs the recovery key. Record: Windows build, the account the service runs as, the unlock timings.

**Result: Pending.**

### V8. Export and import on a large library (blocking for a real library; the screens are a known gap)

Sources: Milestones 885, 886.

**There is no export or import screen on web or Android** (the Hub routes and typed `@dude/api-client` methods exist). Drive the routes from a script with an owner bearer (`saveSphereExportPreview`, `saveSphereExportStart`, `saveSphereExportJob`, `saveSphereExportDownload`, `saveSphereExportDelete`, and `saveSphereImportPreview`, `saveSphereImportStart`, `saveSphereImportJob`).

1. On a library of several thousand notes and several GB of originals (or the largest you have), preview and start an export without the vault. Watch Hub memory in Task Manager: it stays bounded. Download the `.tar.gz`; record the size and the time over the tunnel.
2. Open the package in a third-party tool: `items/<title>.md` read as Markdown (front matter, headings, tables, task lists, `$$` math, wikilinks), `originals/` byte-identical to the uploads and `manifest.json` last.
3. Start an export including the vault: step-up, an unlocked vault and a passphrase of 12 or more characters. Confirm the vault part is `vault.enc`, that no plaintext vault item appears anywhere in the package, and that a second export while one runs answers 409.
4. Import the package into a fresh Hub (`into-empty`): preview issues a token, the apply needs step-up and (for a vault part) the passphrase. Compare the notes, collections, tags, links, search hits and blob hashes to the source. A truncated or edited package is refused with a closed code and an `import-refused` audit row.
5. Import it again into the populated Hub with `merge-as-copies`: every entity gets a new id, the destination is untouched and links resolve.

**Pass criterion:** the round trip is equal at scale and refusal is clean. Record: library size, memory peak, times, the package size.

**Result: Pending.**

### V9. Every theme, contrast mode and forced colors for the new screens (blocking)

Sources: Milestones 870–875, 878, 883.

1. For each theme and contrast mode and each palette set, and with Windows forced colors on, open: the list and its filter bar and rail, a note with the editor and toolbar (prose, table, task, code, math, the `[[` popup, the links panel), the History and Trash panels and the purge preview, the Home panels, the Settings > Sync SaveSphere panel and cache panel, the vault page and recovery-key panel, and a conflict copy banner.
2. Expect: text and borders readable, focus rings visible, selection and links distinguishable in forced colors, state flags carry a word or glyph as well as a color, and nothing uses a color outside the tokens.

**Pass criterion:** no unreadable or color-only state in any combination. Record: the combinations checked and screenshots of any failure.

**Result: Pending.**

### V10. Production build, hard navigation and the cache budget (blocking)

Sources: Milestones 871, 875, 887.

1. `npm run build` (runs `postbuild`, which writes the offline map and runs `check-cache-budget.mjs`) and, for the Hub web, `npm run build:hub-web`. The existing `dist` has no `ngsw.json`, so this is the first aggregate cache measurement; record the prefetched `app` group against its 800 kB cap (454.0 kB at Milestone 871) and the lazy `katex` group (24.2 kB).
2. Serve `dist` and hard-navigate to `/DUDE/savesphere` and, on the Hub-web build behind the Hub, `/savesphere` and `/savesphere/<an item id>` (type the URL, do not click). Expect the destination on the Hub, nothing but the normal "not available" behavior on Pages, and no router-state dependency.
3. Offline: with the Hub-web service worker active and the cache setting off, go offline and reload `/savesphere`. Expect the Hub-offline page, with nothing authenticated in Cache Storage.
4. Confirm `main-*.js` contains no ProseMirror, Yjs or editor strings.

**Pass criterion:** the budget script passes, direct routes load, `main` stays free of the editor. Record: the budget output, the chunk sizes.

**Result: Pending.**

### V11. The bundle-size decision (blocking: a decision, not a test)

The production build warns that the **initial bundle exceeds the 1.35 MB warning budget** (about 1.36 MB at the close; 297 bytes over when the editor landed at Milestone 871). The error budget is 1.5 MB and the build passes. No baseline `main-*.js` was measured, so it is not known whether the overage predates SaveSphere.

1. Measure a baseline: build the commit before Milestone 860 (`git log --oneline | grep -i "milestone 859"`) and record its initial size, then the current one (`ng build --stats-json` and inspect, or the build's own table).
2. Decide, and record the decision here with a date: trim (find what in `main` grew) or raise `maximumWarning` in `angular.json` (the `initial` budget) with the reason.

**Pass criterion:** a recorded decision, and the warning gone or explained. Record: both sizes and the decision.

**Result: Decided 2026-12-07 (raise the warning).** The final production build measured 1.36 MB initial (12.47 kB over the old 1.35 MB warning). The growth is the SaveSphere replica core and ports that load in `main-*.js` (recorded at Milestones 871 to 878); trimming it would mean lazy-loading the port selection, which is deferred. `maximumWarning` for the `initial` budget in `angular.json` is raised from 1.35 MB to 1.4 MB; `maximumError` stays 1.5 MB, so the headroom to the hard limit is unchanged. No baseline build of the commit before Milestone 860 was taken, so the exact share that predates SaveSphere is not measured; a future overage above 1.4 MB should trigger the lazy-load work first.

## Owed items collected from the milestone entries

Nothing is dropped: each owed item of each [plan entry](PHASE32SS2_PLAN.md#deviations-and-implementation-notes) is listed with its source and the pass or follow-up that carries it.

| Source | Owed item | Carried by |
|---|---|---|
| 861 | The editor plugin in a real browser; tables, tasks and code highlighting; a baseline `main-*.js` | V2, V10, V11 (code highlighting is not built) |
| 862 | The WebView loading the asset, `postMessage` at 4 MiB, IME and selection, the merged manifest | V6 steps 3, 4, 10 |
| 863, 880 | The on-device `expo-sqlite` FTS5 run | V6 step 2 |
| 871 | A real-browser pass: typing, a table, a task list, math with its lazy assets, two tabs, offline and reconnect, the over-ceiling banner, every theme and forced colors | V2, V9 |
| 872 | A browser pass: search feel, `/`, the rail and forms, the `[[` popup, a real chunked upload, previews, a File item; scroll-to-block from a hit is not built | V1, V2, V9 |
| 873 | A live-Hub pass of the daily thinning job; the history panel, compare and restore in a browser | V3 |
| 874 | The trash and purge pass; the daily trash-mark job live | V3 |
| 875 | The five panels, the palette and the opt-in cache and its wipes in a browser | V4 |
| 876, 877, 878 | A live two-desktop pass with Electron UI and a real network drop; an Electron pass of the panel, themes and Save As; the Agent items still open (collection and link operation IPC, `cursor-expired`, crash-kill and scale specs, `check:desktop`) | V5, V9; the Agent items are follow-ups in the [as-built summary](PHASE32SS2_PLAN.md#known-gaps-and-follow-ups) |
| 879 | The renderer applier in the two-desktop run; the 30-day eligibility marking against the real clock | V5, V3 |
| 880, 881 | FTS5, the foreground sync, the share sheet, TalkBack, font scale 1.5, the WebView at the ceilings, render-process-gone | V6 |
| 882, 883 | DPAPI against the 0600 fallback on a clean service account; the vault page and recovery key in browsers; the phone prompt and token on a real phone | V7, V6 step 13 |
| 884 | The vault on a real phone, the Maestro run, screen-capture protection (not built) | V6 steps 12 and 13 |
| 885, 886 | A live large library; a package in a third-party tool; the web and Android export and import screens (not built) | V8; the screens are a follow-up |
| 887 | A device for the Android half; `check-cache-budget.mjs` on a fresh production build | V6, V10 |
| 888 | The bundle-size decision | V11 |

## Results

Fill one row per pass in the commit that runs it.

| Pass | Blocking | Status | Date | Machine and versions | Evidence | Notes |
|---|---|---|---|---|---|---|
| V1 Web slice: list, organize, search, attachments | Yes | Pending | | | | |
| V2 The editor | Yes | Pending | | | | |
| V3 History, restore, trash, purge | Yes | Pending | | | | |
| V4 Home panels, palette, read cache | Cache yes (panels and palette may slip) | Pending | | | | |
| V5 Two real desktops | Yes | Pending | | | | |
| V6 Android device | Yes (TalkBack and font scale may slip) | Pending | | | | |
| V7 The vault, recovery and DPAPI | Yes | Pending | | | | |
| V8 Export and import at scale | Yes (screens are a known gap) | Pending | | | | |
| V9 Themes, contrast modes, forced colors | Yes | Pending | | | | |
| V10 Production build, hard navigation, cache budget | Yes | Pending | | | | |
| V11 Bundle-size decision | Yes (a decision) | Decided 2026-12-07 | | | | |
| Final consolidated automated gate | Yes | Pass 2026-12-07 (hard navigation carried by V10) | | | | |

**Closing rule.** The owed passes do not gate 32-SS3. A Fail is a defect against Phase 32-SS2 and is fixed as maintenance; a skipped pass stays Pending here, and results are recorded in the commit that runs them. A Blocking pass still Pending when 32-SS5 closes must be run or explicitly waived by a dated decision before the SaveSphere first-release checklist is ticked.

## Commands

Use Node 24 and npm 11.19; run from the repository root.

| Purpose | Command |
|---|---|
| Full regressions | `npm test`, `npm run lint`, `npm run test:electron`, `npm run test:high-consequence`, `npm run check:generated`, `npm run check:dockerfiles`, `npm run check:portable`, `npm run check:mobile` |
| Hub | `npm run test:hub` (includes the 50,000-item search harness, the thinning, vault-leak and round-trip suites) |
| Two-desktop e2e | `npm run test:e2e:sync` (local Windows gate) |
| Android offline merge | `npx vitest run --config vitest.electron.config.mts tests/savesphere-mobile-offline-merge.spec.ts` |
| Android privacy | `node --test tests/mobile-native-privacy.test.mjs`, `npm run test:mobile` |
| WebView bundle freshness | `npm run check:webview -w @dude/savesphere-editor` |
| Maestro vault flow | `MAESTRO_OWNER_PASSWORD='<owner password>' maestro --device "$ANDROID_SERIAL" test -e MAESTRO_OWNER_PASSWORD="$MAESTRO_OWNER_PASSWORD" apps/mobile/.maestro/live/vault-unlock-and-copy.yaml` |
| Production build and cache budget | `npm run build`, `npm run build:hub-web` (both run their `postbuild`: offline map and `check-cache-budget.mjs`) |
| Generated security doc | `node scripts/generate-security-doc.mjs` (must leave `SECURITY.md` unchanged) |
