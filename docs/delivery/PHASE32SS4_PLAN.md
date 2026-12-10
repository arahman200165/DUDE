# Phase 32-SS4 implementation decisions

Status: **IN PROGRESS: decisions recorded at Milestone 962 (2026-12-10), Milestones 962 to 997; the spikes (963 to 966) are next.** The decisions below were drafted on 2026-12-10 after owner Q&A and a review of the as-built Hub, web, desktop and Android code. Milestone 962 recorded them and changed documentation only. The spikes (963 to 966) end in a recorded go/no-go, and the as-built entries under [Deviations](#deviations-and-implementation-notes) amend the decisions as milestones land; where an entry contradicts a decision as worded here, the entry wins. Decisions PD-217 to PD-239 govern the SaveSphere Ink and PDF work (Milestones 962 to 997):

- the document kinds (note bodies, canvases and PDF annotation layers) and the `canvas` type;
- the portable ink model, one ink engine and its renderer;
- inking on every pen-capable surface, with `androidx.ink` on Android and Pointer Events on Windows and the web;
- hybrid notes: the `inkBlock` and `image` editor nodes, paper backgrounds, shape snapping and convert-to-text;
- handwriting recognition at write time, stored with the ink;
- the PDF viewer, the separate annotation layer and "Export annotated copy";
- the Android document scanner;
- the recognition engines on the Hub, OCR coverage and the backfill of "awaiting text recognition";
- the Samsung Notes PDF fidelity pass;
- search over handwriting, scans and annotations, on the Hub and on the replicas;
- the infinite canvas and live item cards.

These decisions refine the program decisions PD-127, PD-129, PD-132, PD-135 and PD-161 ([SaveSphere program decisions](PHASE32SS_PLAN.md), [32-SS2 decisions](PHASE32SS2_PLAN.md)) and the 32-SS3 decisions PD-182 and PD-198 ([32-SS3 decisions](PHASE32SS3_PLAN.md)). Where they differ, the refinement wins. Milestone 962 amended those decisions so no stale rationale remains. The [ROADMAP 32-SS4 entry](ROADMAP.md#phase-32-ss4) sets the scope and the exit gate. The Hub keeps a single owner and a single environment (PD-027).

**Out of scope here** (32-SS5 and later, PD-140):

- transcription of audio and video, which stays 32-SS5 (the "transcription backfill" in the 32-SS3 as-built summary is corrected at Milestone 962);
- any cloud recognition adapter: 32-SS4 builds the provider interface and the settings only (PD-229), and the first adapter arrives with the 32-SS5 AI-provider work;
- recognition languages other than English;
- the native `.sdocx` parser, which stays a stretch item after 32-SS4 (PD-132);
- a searchable-PDF export with an invisible OCR text layer;
- annotation of DOCX, EPUB or other non-PDF documents, and of standalone image file items (images are inked inside notes and on canvases);
- offline editing on Hub web in a browser (the as-built web editor has no offline document outbox; offline ink is a desktop and Android property);
- live collaborative cursors, AI organization, owner-defined types and properties, and guests.

New scope needs a dated PD-140 entry.

**Owner Q&A, 2026-12-10 (locked):**

| Question | Answer |
|---|---|
| Canvas scheduling | In 32-SS4, as the last track (Track D), after ink, PDF and recognition |
| Hybrid ink layout | Ink blocks between paragraphs, page-wide, growing in height |
| Where recognition runs | **Local, plus an opt-in cloud provider** |
| Cloud provider | **Pluggable, none built**: the interface and the settings now, the first adapter in 32-SS5 |
| Pen hardware for the physical passes | All three: a Galaxy S25 Ultra, a Galaxy Tab with S Pen and a Windows pen device |
| Document scanner | The ML Kit document scanner from Google Play services |
| Where ink can be written | Any pen-capable surface, Hub web in a browser included; finger and mouse ink behind a toggle |
| "Export annotated copy" | Real PDF annotations, with a "Flatten" option |
| Ink extras | Convert to text, shape snapping, paper backgrounds, and the `image` node with ink over images |
| Canvas engine | **Left to me, with no compromise on quality and no cost**: our own engine on Yjs (PD-233) |
| Recognition languages | English only |
| Scan output | A choice at scan time: a new PDF item, or pages added to the open note |
| Hub host | Windows engines when the Hub runs on Windows, Tesseract as the fallback |
| PDF annotation tools | Text markup, comments, text boxes and a page outline panel, plus ink, the eraser and the lasso |
| Samsung Notes | A spike recovers vector ink as SaveSphere strokes; PDF plus OCR if it fails |
| Live item cards | A live preview that opens the item, with a backlink and a tombstone after a delete |

The Phase 32-SS4 acceptance document (`PHASE32SS4_ACCEPTANCE.md`, Milestone 997) records the automated exit gate, the owner's Samsung Notes real-export run and the three physical device passes as a guided script, following the 31E to 32-SS3 convention. Unlike 32-SS3, the physical passes **gate the closure of this phase** (PD-237), because the roadmap's exit gate names them and the owner has all three devices.

## Decisions

### PD-217 — Sequencing: decisions, four spikes with a go/no-go, then four gated tracks

The work runs in this order:

1. Decisions (Milestone 962).
2. Four spikes (963 to 966), ending in a recorded go/no-go.
3. **Track A, ink core and hybrid notes** (967 to 975): the document kinds and the `canvas` type rebuild, the ink package, the `inkBlock` and `image` nodes, authoring on the web, the desktop and Android, write-time recognition, convert-to-text.
4. **Track B, PDF and scanner** (976 to 982): the annotation layer, the viewer, the annotation tools, the Android PDF bundle, "Export annotated copy", the scanner.
5. **Track C, recognition and Samsung Notes** (983 to 989): the Hub recognition framework, the Windows recognizer helper, the Tesseract fallback, OCR coverage and the backfill, the Samsung Notes pass, search on the replicas.
6. **Track D, canvas** (990 to 995): the canvas engine, ink and images on the canvas, live item cards, the canvas on every surface.
7. The exit suites (996) and the as-built documentation with the acceptance script (997).

Each track ends with a gate milestone running that track's suites. A track starts only when the previous track's gate is green. Track C depends on Track A's in-document recognition records and on Track B's PDF page model, so it cannot start early. Track D reuses the finished ink engine.

The go/no-go requires each of these proofs:

- **Ink (963):**
  - on an emulator and on the owner's S25 Ultra, an `androidx.ink` `InProgressStrokesView` placed over the note WebView draws front-buffered wet strokes, hands each finished stroke over the bridge to the WebView, and the WebView's dry rendering replaces it without a visible gap, flicker or jump;
  - in Electron on Windows, Pointer Events deliver pressure, tilt and twist from a Windows pen, and a `desynchronized` canvas with coalesced and predicted events keeps the pen-to-pixel latency within the bound the spike measures and records;
  - the stroke codec of PD-219 stores a page of dense handwriting within a measured byte budget, and the encoded Yjs state for a heavy note (the spike's 20-page fixture) is recorded against the PD-161 4 MiB ceiling;
  - the renderer choice of PD-220: whether the open-source C++ stroke core that `androidx.ink` wraps compiles to WASM under an acceptable licence and size, and renders strokes the same as Android does; otherwise a TypeScript port of the same brush model passes a visual-diff threshold against Android renders.
- **Recognition (964):**
  - `Windows.Media.Ocr` and a Windows ink recognizer (`InkAnalyzer` or `InkRecognizerContainer`) run from a C++/WinRT helper **under the Hub's Windows service account**, outside an interactive session, with the English language pack present;
  - `tesseract.js-core` with the English model runs in the Hub worker pool inside the SEA executable and the Docker image, within the worker memory cap;
  - ML Kit Digital Ink Recognition downloads the English model and recognizes strokes on the S25 Ultra (owed on the device; emulators have no Play services);
  - Samsung Notes PDF ink is recovered from vector paths as strokes on the synthetic fixture and on at least one of the owner's real exports, and those strokes recognize through the Windows ink recognizer;
  - recall and character-error figures on the spike's English corpus (printed scans, photographed pages, handwriting images, Samsung pages) are recorded per engine; they become the thresholds of the Track C suite.
- **PDF and scanner (965):**
  - pdf.js renders a 50 MB, 500-page PDF inside the locked Android WebView (no file access, `connect-src 'none'`), delivered by the mechanism the spike picks, with page virtualization and a text layer;
  - a text-markup anchor (page, PDF user-space quads, quoted text) survives zoom, rotation and a re-render;
  - an annotated copy written by the candidate library (pdf.js `saveDocument` or a maintained `pdf-lib` fork) opens with its highlights, ink, comments and text boxes intact in Acrobat Reader, Edge and Samsung Notes, and the original's SHA-256 is unchanged;
  - the ML Kit document scanner returns JPEG pages and a PDF to a Kotlin module; when Play services are missing (CI emulators) the module reports "unavailable" without crashing.
- **Canvas (966):**
  - the prototype engine pans and zooms 5,000 mixed elements (ink, text, shapes, images, cards) at 60 frames per second on desktop Electron and at least 50 on the S25 Ultra WebView;
  - two offline replicas edit the same canvas (add, move, erase, z-order) and merge without loss or duplication;
  - a text element edits with IME input on Android and on Windows.

A failed proof is recorded here and is not worked around. A failed canvas proof does not block Tracks A to C; it reopens PD-233 with the owner.

Gates run roughly every four commits (marked ⟂): `npm run lint`, `npm test`, `test:hub`, `test:electron`, `test:packages`, `test:high-consequence`, `test:mobile`, `check:mobile`, `check:dockerfiles`, `check:generated`, `check:inventory` and `hub:compile`. After `ng build`, the direct routes `/savesphere`, `/savesphere/inbox` and `/savesphere/<id>` for a note with ink, a PDF item and a canvas are hard-navigated. Android Kotlin modules also run `./gradlew :<module>:testDebugUnitTest`.

### PD-218 — Document kinds: one document store for note bodies, canvases and PDF annotation layers; the `canvas` type

As built, a Yjs document is keyed by its item: one item, one body. 32-SS4 needs a canvas document and one annotation document per annotated PDF, so documents get their own identity.

- **Document kinds.** The `docs` table (and the replica `docs` tables) gain a `doc_id` and a closed `kind`: `note-body`, `canvas`, `pdf-annotations`. Existing rows become `note-body` with a deterministic `doc_id` derived from the item, so no client has to rewrite an ID.
- **Annotation layers.** A `pdf_annotation_layers` table maps (`item_id`, `attachment_id`, `source_sha256`) to a `doc_id`. The layer follows the exact bytes: a different PDF is a different layer (PD-226).
- **Routes and sync.** The WebSocket `/api/v1/savesphere/doc` and the replica `items/:id/doc[/updates]` routes accept a `doc_id`. The old item-keyed forms stay as aliases for `note-body`. `doc_updates` and `doc_pending` key on `doc_id`. Sync limits (PD-161) apply per document.
- **The `canvas` type.** `canvas` joins the closed item-type enum (PD-156, PD-182). It is added now, in the same table rebuild, so 32-SS4 rebuilds `items` once per store:
  - `savesphere.db` 0026 (items rebuild with `canvas`, the `docs` kind and `doc_id`) and 0027 (`pdf_annotation_layers`, recognition tables of PD-229);
  - the desktop replica version 3;
  - the Android replica, `MOBILE_SCHEMA_VERSION` 4.

  The type stays hidden in the "New" menus until Track D.
- **Backup, export and data scope.** Every new table is classified for backup v2; the DUDE-format export (32-SS2) carries all three document kinds and the annotation-layer map; `data-scope-entities.json` gains each entity with its code (PD-235).

### PD-219 — The portable ink model and how it merges

This settles the architecture document's proposal (strokes in a keyed `Y.Map`, delta-encoded points).

- **A stroke** has a stable ID, a tool (`pen`, `highlighter`), a brush family and size, a colour, an optional affine transform, and an input stream of points. Each point carries x and y in the container's coordinate space, pressure, tilt, orientation and a time offset.
- **Encoding.** A stroke's points are one `Uint8Array` value: quantized (positions to 1/64 of a unit, pressure, tilt and orientation to 8 bits), delta-encoded and varint-packed. The metadata sits beside it in the same entry. The exact quantization is fixed by the Milestone 963 measurement and versioned in the codec.
- **Where strokes live.** In a `Y.Map` keyed by stroke ID, one per ink container: an ink block, an image's ink overlay, a PDF page in an annotation layer, or a canvas.
- **Merge semantics.**
  - Concurrent additions are both kept.
  - Erasing a whole stroke deletes its key.
  - A partial erase deletes the key and adds the surviving pieces as new strokes with new IDs.
  - A lasso move or resize writes the stroke's transform, never its points, so a move and an erase of the same stroke resolve by key: the erase wins and the move is a no-op.
  - A recolour or resize of a deleted stroke is a no-op.
- **Colour.** The default pen colour is `auto`, which renders as the theme's foreground on every theme, contrast mode and palette. Explicit colours are content data and render as stored (the architecture document's rule); the colour picker warns when a chosen colour has low contrast on the current theme.
- **Size.** A note's ink counts against its document's PD-161 ceilings. Milestone 963 measures a dense page and sets two limits, recorded here as an amendment: the strokes per container and the encoded ink bytes per note. At the limit, the editor stops new strokes in that container and offers "Continue in a new ink block". A Yjs deletion frees the stroke's binary content through garbage collection; the measurement confirms it.

### PD-220 — One ink engine and one renderer everywhere

- **`@dude/savesphere-ink`** is a framework-free package used by the web, Electron, the Android WebView bundles and the Hub. It holds:
  - the stroke model and codec;
  - the `Y.Map` stroke store with the PD-219 operations;
  - the brush definitions (pressure pen, marker, highlighter);
  - hit testing for the erasers and the lasso;
  - shape fitting (PD-223);
  - SVG and PNG rendering for exports, mirror files and recognition input.
- **The renderer.** Milestone 963 chooses between two options. The first is the open-source C++ stroke core under `androidx.ink`, compiled to WASM, which gives identical geometry on every surface; it needs an acceptable licence and size, and the spike confirms both. The second is a TypeScript port of the same brush model, held to a visual-diff threshold against Android renders. Either way, Android's wet strokes come from `androidx.ink` itself, and the dry strokes everywhere come from this renderer.
- **Rendering.** Strokes are tessellated once and cached per stroke, then drawn to a canvas per container, with tile caching for large canvases. View-only surfaces use the same renderer, so ink looks the same everywhere.

### PD-221 — Inking on every pen-capable surface

This amends PD-129's "view-only elsewhere": ink can be written on any surface with a pen.

- **Surfaces.**
  - **Android app:** a native low-latency layer (PD-222).
  - **Windows desktop app:** Pointer Events in the shared editor.
  - **Hub web in a browser:** Pointer Events when a pen is detected, for example on a Surface or an iPad.
  - **Without a pen:** ink is view-only. A per-device **"Draw with finger or mouse"** toggle lets touch or mouse create ink, and it is off by default.
- **Tools.**
  - The pen and the highlighter.
  - A stroke eraser and a partial eraser.
  - A lasso that selects, moves, resizes, recolours, deletes and copies.
  - Colours, with `auto` as the default, and three widths per tool.
  - Pressure and tilt.
  - Undo and redo, kept in the Yjs `UndoManager` scoped to the local origin.
- **Pen handling.**
  - While a pen is down or hovering, touch is ignored for drawing: that is the palm rejection. Two-finger touch pans and zooms.
  - The S Pen side button, `BUTTON_STYLUS_PRIMARY`, is a temporary eraser.
  - A Windows pen's eraser end and barrel button are the eraser.
- **Windows and the web.**
  - A `desynchronized` 2D canvas for wet strokes.
  - `getCoalescedEvents()` for fidelity and `getPredictedEvents()` for perceived latency.
  - `touch-action: none` only on ink containers, so the editor still scrolls.

### PD-222 — Android: an `androidx.ink` wet layer over the WebView editor

The Android note editor is a WebView because Hermes cannot run Yjs (PD-157, PD-173), and Kotlin cannot merge Yjs either. So:

- **A new local Expo module, `dude-devtools-ink`** (Kotlin, in the `dude-devtools-hub` module pattern), hosts an `androidx.ink` `InProgressStrokesView`. It uses the View-based API, so Compose stays out of the release build. The view is laid over the WebView and clipped to the rect of the active ink container. The WebView reports that rect over the bridge on every scroll, zoom and layout change.
- **Flow.**
  1. The pen goes down inside the rect.
  2. Kotlin draws the wet stroke front-buffered.
  3. When the stroke finishes, Kotlin converts it to the portable form of PD-219 at the native boundary and sends it over the bridge.
  4. The WebView commits it to the document and renders it dry.
  5. The WebView acknowledges, and Kotlin removes the wet stroke.

  Milestone 963 proves the handoff has no visible gap. Eraser and lasso gestures run in the WebView, on pointer events forwarded with the stroke stream.
- **The bridge.** The versioned bridge protocol (`packages/savesphere/src/bridge`) gains ink messages: container rect, tool state, stroke commit, acknowledge and cancel. The protocol version is bumped, and the editor WebView bundle is rebuilt.
- **Policy.** The module adds no permission and exports no component. The privacy test (`tests/mobile-native-privacy.test.mjs`) stays an exact allowlist.

### PD-223 — Hybrid notes: the `inkBlock` and `image` nodes; paper backgrounds; shape snapping; convert to text

- **`inkBlock`** is a block node in the editor schema, with a block ID (PD-165's block-ID set grows), a height and a paper background (`none`, `ruled`, `grid`, `dotted`). Its strokes are in a `Y.Map` named `ink:<blockId>` in the same Y.Doc, not inside the `Y.XmlFragment`, so text edits never touch stroke data. The block spans the page width and grows downward as you write near its bottom edge. A block deleted in the text also deletes its strokes. A concurrent "delete block" and "add stroke" resolves to the block deleted; the orphaned map is collected by the materializer.
- **`image`** is a block node that references an attachment by SHA-256, with alt text, a width and an optional ink overlay (`ink:<blockId>`, in the image's pixel space). This closes the 32-SS3 deferral (PD-182, the dated PD-140 entry of 2026-12-07).
  - Images are shown inline on the web, on the desktop and on Android. Android loads the blob through the bridge, and the WebView keeps `connect-src 'none'`.
  - Pasting or dropping an image into a note creates an attachment and an `image` node.
  - Android gains "Add image" and "Add file" on the note screen. As built, it has no upload from the item screen; this uses the 32-SS3 streaming transport.
  - An owner-triggered **"Show linked images inline"** action previews, then rewrites, the `[image: name]` links that importers and capture wrote (PD-182) as `image` nodes when the link resolves to an attachment of the same item. It is idempotent and undoable through history.
- **Schema version.** The editor schema version and the bridge protocol version are bumped together. Web, Electron and the Android bundle ship together, so no client opens a document with nodes it does not know. An older Android build shows a "Update DUDE to edit this note" read-only notice instead of dropping nodes.
- **Markdown, the mirror and export.**
  - An ink block exports as `![ink](<item>.ink/<blockId>.svg)` plus the SVG, rendered by PD-220.
  - An image exports as `![alt](<attachment path>)`, with its overlay flattened into a sibling SVG.
  - Ink is read-only in the mirror (the architecture document's rule): edits to the SVG files are ignored and logged. `applyMarkdownEdit` and `mergeText3` treat `inkBlock` and `image` lines as opaque blocks keyed by their ` ^id`.
- **Paper backgrounds** are display only. Their lines take theme tokens and are never exported as ink.
- **Shape snapping.** Holding the pen still for 500 ms at the end of a stroke fits it to a line, an arrow, a rectangle, an ellipse or a triangle. Fitting is least-squares, in `@dude/savesphere-ink`. If the fit misses its threshold, the stroke stays freehand. The snapped shape is stored as a stroke with a `shape` hint, so it stays an ink stroke for merge and erase.
- **Convert to text.** A lasso selection offers "Convert to text". It inserts a paragraph after the ink block with the recognized text (PD-224) and deletes the selected strokes, in one undoable transaction. When no recognizer has produced text for the selection yet, the action waits for recognition or explains why it is unavailable.

### PD-224 — Handwriting recognition at write time, stored with the ink

Recognized handwriting is part of the document, not a derived artifact.

- **The record.** Each ink container keeps a recognition record beside its strokes, in the same Y.Doc. The record holds:
  - the text, as lines with stroke-ID spans;
  - the engine and its version;
  - the language;
  - a hash of the stroke set it covers.

  A record whose hash no longer matches the strokes is stale.
- **Why it lives in the document.** The record syncs and merges like the strokes. Every replica can index it offline: the WebView or the renderer derives the passages, as it does for text today. It also needs no exception to the rule that derived artifacts are Hub-computed and never trusted from a writer, because the record is owner content written by the owner's device.
- **Engines on the writing device.**
  - **Android:** ML Kit Digital Ink Recognition, English, inside `dude-devtools-ink`. The model is downloaded from Google once, after an explicit prompt that names Google and the size the spike measures. If the owner declines, the Hub recognizes the ink instead.
  - **Windows desktop app:** a new `recognizeInk` method on the `windows-sys` helper (C++/WinRT, the Windows ink recognizer). It goes on the closed `SYS_READ_METHODS` allowlist, with bounded validators in `sys-validation.ts`, the preload and the fake bridge. The renderer sends strokes, never paths.
  - **Hub web in a browser:** no local engine. The Hub fills in the record (below).
- **Timing.** Recognition runs after the pen has been idle for 2 seconds in a container, and only over containers with stale records.
- **The Hub fallback.** The `ink.recognize` job (PD-235) scans updated documents for containers with a missing or stale record, older than 10 minutes. The Hub writes the record into the document as a Hub-origin Yjs update, as `CaptureService` already authors documents. On Windows it uses the recognizer helper (PD-229). On a Linux or Docker Hub it renders the strokes to PNG and runs Tesseract, which is weak on handwriting and is recorded as such in the record's engine field.
- **The vault.** Vault items are never recognized on the Hub (PD-138). On a device, recognition of a vault note's ink stays on the device and goes into the vault note's own document, which keeps the vault's encryption and sync rules. The vault-leak suite proves that no recognition text reaches FTS outside the vault's rules.

### PD-225 — The PDF viewer: pdf.js everywhere

- **One viewer package.** `@dude/savesphere-pdf` wraps `pdfjs-dist` (already a Hub dependency, 6.5.x) in a framework-free viewer, and every client uses it.
- **The viewer.**
  - Page virtualization and HiDPI rendering.
  - A text layer for selection and find-in-document.
  - Zoom, fit-width and rotation.
  - The **page outline panel**: thumbnails, the PDF's own outline and a list of the owner's annotations, each of which jumps to its place.
  - The document is framed by the shared preview-background primitive (`app-preview-background`), so a user's document is not forced into the app theme.
- **On each client.**
  - **Web and Electron:** loaded lazily under `/savesphere` or behind `@defer`, with the pdf.js worker as its own chunk, so the initial bundle does not grow.
  - **Android:** a second WebView asset bundle, `assets/savesphere-pdf`, under the same lockdown as the editor bundle (no file access, incognito, `about:blank` only, `connect-src 'none'`). The bytes are delivered by the mechanism Milestone 965 picks; a request interceptor that serves only the one blob is the preferred one.
- **Serving.** Blob serving keeps `application/octet-stream` with `attachment` for direct navigation (32-SS2). The viewer fetches the bytes as authenticated data and never navigates to the blob.
- **Where it opens.** PDF `file` items and PDF attachments of notes both open in the viewer. The download and "open with" actions stay.
- **Hostile input.** A malformed or hostile PDF can only fail inside pdf.js in a sandboxed renderer or WebView. Track B's suite feeds the hostile-PDF corpus to the viewer and to the Hub export worker.

### PD-226 — The PDF annotation layer: separate, layered on the exact bytes, never touching the original

- **The layer.** Annotations live in a `pdf-annotations` document (PD-218), one per (item, attachment, source SHA-256). The PDF blob is never rewritten: annotation writes never reach the blob store's original. The Track B suite hashes every original before and after every annotation path, including the export.
- **Tools.**
  - **Text markup:** highlight, underline and strike-out over a text selection. The anchor is the page index, the quads in PDF user space and the quoted text, so it survives zoom, rotation and a re-render.
  - **Comments:** a sticky note on a point or attached to a markup. The body is a `Y.Text`.
  - **Text boxes:** typed text at a position on the page, with a size and a font size; this is how the owner fills a non-interactive form.
  - **Ink:** the PD-219 engine. Each page is an ink container in page space. Inking works on every pen-capable surface (PD-221), with the Android wet layer of PD-222.
  - **Eraser and lasso**, as for ink.
- **Merging.** Every annotation is an entry keyed by ID in a per-page `Y.Map`. They merge the same way strokes do (PD-219): concurrent additions are kept, and a delete wins over a move.
- **Search.** Comment text, text-box text and the recognized text of annotation ink are indexed as `annotation` passages with a page anchor (PD-232).
- **A different file.** A new version of a PDF (an edited Samsung Notes export is a new item, as built) starts with an empty layer. No automatic transfer of annotations between different bytes is attempted.

### PD-227 — "Export annotated copy"

- **Where it runs.** The export is a Hub worker job, `pdf.export-annotated` (PD-235). It runs the same way from every client, Android included, and it runs where Yjs and the blob store are.
- **What it writes.** By default every annotation is written as a standard PDF annotation object: `Highlight`, `Underline`, `StrikeOut`, `Ink`, `Text` with a popup for comments, and `FreeText`. Each has an appearance stream, so it shows the same in Acrobat Reader, Edge, Samsung Notes and other viewers and stays editable there. It is appended as an incremental update, so the original page content is untouched byte-for-byte.
- **Flatten.** The **"Flatten"** checkbox burns the annotations into the page content instead.
- **The library.** Milestone 965 chooses between pdf.js `saveDocument` and a maintained MIT `pdf-lib` fork. pdf.js is preferred if it writes every annotation type above, because it adds no dependency.
- **The result.** A new `file` item, "<title> (annotated)", is created in the same notebook. It is linked to the source item and lands outside the inbox, because it is app-created (PD-183). The source item and its original are untouched.
- **Limits.** Hostile or encrypted PDFs fail cleanly with a reported error code, and password-protected PDFs are refused with "remove the password first".

### PD-228 — The Android document scanner: ML Kit from Google Play services; the owner chooses where each scan goes

- **The scanner.** A new local Expo module, `dude-devtools-scanner`, wraps the ML Kit document scanner (`play-services-mlkit-document-scanner`). It provides:
  - edge detection and perspective correction;
  - clean-up filters;
  - multi-page scans, with JPEG pages and a PDF.

  It runs in Google's own activity, so DUDE requests **no CAMERA use and no new permission** for scanning. Play services are already in the release APK through `expo-camera` (verified in the 32-SS3 spike's merged manifest), so the scanner adds a module, not a new platform dependency.
- **Disclosure.** The scanner is disclosed in `SECURITY_ARCHITECTURE.md` and in the Android privacy notes: the module and its UI come from Google Play services. The privacy test's exact component allowlist is updated if the merged manifest gains a non-exported scanner component, as a recorded security decision.
- **Where it starts.** From the SaveSphere capture screen, and from a note's toolbar.
- **The choice at scan time.** A sheet offers two destinations:
  - **New PDF item:** the PDF goes through the 32-SS3 file capture queue and the WorkManager upload, so it works offline. It becomes a `file` item and lands in the inbox (PD-183). The Hub OCRs it (PD-230).
  - **Add to this note** (offered only when the scan started from a note): each page becomes an image attachment and an `image` node (PD-223), appended at the cursor. When the device is offline, the pages are queued as note attachments and placed in the document immediately as pending images. The Hub OCRs each page image (PD-230).
- **Without Play services.** On a device without them (CI emulators, de-Googled ROMs), the scan buttons are hidden and a settings line explains why. The Kotlin unit tests and an emulator flow cover this path; the scanning flows are owed device passes.

### PD-229 — Recognition engines on the Hub: Windows first, Tesseract as the fallback; the cloud slot built empty

This amends PD-135 for OCR and handwriting. 32-SS4 picks the **local** engines and builds the provider interface. Whether a cloud adapter is ever used stays a 32-SS5 decision.

- **The recognition framework** (`apps/hub/src/savesphere/recognition/`) has:
  - processors with stable IDs and versions;
  - an engine selector;
  - per-page and per-region confidence;
  - provenance on the derived artifact (processor, version, engine, parameter hash, source SHA-256, time), following the 32-SS3 derived-artifact identity.

  A new engine or version re-runs only through an owner-triggered "Re-run recognition" action, never automatically over the whole library.
- **Windows: the recognizer helper.** A Hub-shipped native helper, `dude-recognizer.exe`, built from `native/` with the same C++/WinRT toolchain as `windows-sys`. It runs two engines:
  - `Windows.Media.Ocr` for printed text in images, scans and rendered PDF pages;
  - the Windows ink recognizer for strokes: recovered Samsung strokes (PD-231), and Hub-fallback ink recognition (PD-224).

  It is spawned per job like the worker processes: an allowlisted environment, scratch directory, wall-clock kill and image-size limits. Images are decoded with WIC inside the helper, after the PD-236 header and dimension checks. Milestone 964 proves it runs under the Hub's Windows service account.
- **Tesseract: the fallback.** `tesseract.js-core` (WASM, Apache-2.0) with the English LSTM model runs in the Hub worker pool. The Hub uses it when the helper is unavailable: on a Linux or Docker Hub, or when the English OCR language pack is missing on Windows. Settings report which engine is active and why.
- **Language.** English only. The language is a setting with one value, so adding a language later is data and tests, not a schema change.
- **The cloud slot.** The provider interface for `vision/OCR` and `handwriting` (PD-135) is built, with the settings screen showing "Cloud provider: none". It already holds the hooks a future adapter needs:
  - a per-item "never send to cloud" flag, stored now;
  - the vault always excluded;
  - a monthly page cap;
  - the disclosure text.

  No adapter is built in 32-SS4.

### PD-230 — OCR coverage and the backfill

**What gets OCR.** Only these, and never vault items:

- images that are `file` originals;
- image attachments of notes, including scanned pages;
- PDF pages without a text layer (fewer than 3 non-space characters, PD-198);
- scanned PDFs;
- the pages of PDF attachments of notes.

This amends PD-198 as built, where only file-item originals were extracted: **note attachments are extracted and recognized too**, so a scan added to a note is searchable.

**How it runs.**

- **Rendering.** PDF pages are rendered to images by pdf.js in the worker at 300 DPI, capped per page, then OCRed.
- **Results.** Each page's text becomes `ocr` passages with a page anchor (PD-232). Pages below the confidence threshold are marked "low confidence" in the item view. A page that recognized nothing keeps "awaiting text recognition" with a reason.
- **The badge.** A successful recognition removes the item's `awaiting-text-recognition` marker row and its page flags, as the 32-SS3 design comment intended.

**Sweeps.**

- **The backfill.** A one-time backfill job walks every `awaiting-text-recognition` artifact, throttled and resumable, after the engine is installed.
- **Lost jobs.** A standing `savesphere-recognition-sweep` job re-enqueues lost extraction and recognition jobs. This closes the 32-SS3 gap "no sweep re-queues a lost text-extraction job".

### PD-231 — The Samsung Notes PDF fidelity pass

This refines PD-132.

- **Render checks.** A harness renders every page of the owner's real Samsung Notes exports with pdf.js and records page count, size and blank-page anomalies. It also runs on the synthetic fixtures. The real-export run is a guided acceptance step, with counts recorded and no content.
- **Vector recovery** (if Milestone 964 says go). Samsung Notes exports usually keep ink as filled or stroked vector paths. A recovery step reads the page's operator list through pdf.js, groups the pen paths into strokes, and passes them to the Windows ink recognizer.
  - The recovered strokes are kept as a derived artifact: a hidden SaveSphere ink layer for that page, so recognition is better and the strokes can later become editable.
  - In 32-SS4 the page is still shown as the PDF. "Edit as ink", which would copy the recovered strokes into a new note, is a dated PD-140 candidate for later, not built here.
  - If vector recovery fails for a page, its rendered image goes to OCR.
- **The result.** Every handwritten Samsung page leaves "awaiting text recognition" in one of three ways: recognized, recognized with low confidence, or "not recognizable" with a reason. The R1 owed run in `PHASE32SS3_ACCEPTANCE.md` is re-run in the 32-SS4 acceptance script.
- **The `.sdocx` parser** stays a stretch item after 32-SS4.

### PD-232 — Search over handwriting, scans and annotations, on the Hub and on the replicas

- **Passage kinds.** The as-built derived passages use kind `snapshot`. 32-SS4 adds closed kinds:
  - `ink`: recognized handwriting from a document, with a block ID or a canvas element ID;
  - `ocr`: from a derived artifact, with a page or image anchor;
  - `annotation`: comments, text boxes and annotation ink, with a page anchor.

  FTS5 is unchanged: the same `doc_blocks_fts`, with the kind in the passage row.
- **Results.** A result says where it was found ("in handwriting", "in a scan, page 4", "in an annotation") and jumps to the place: it scrolls to the ink block, opens the PDF at the page with the region outlined, or centres the canvas element.
- **The replicas.** The replica feed carries derived passages: text only, bounded per item, and never for vault items. The desktop replica's and Android's `passages_fts` therefore find OCR text offline. In-document `ink` passages are derived locally by the WebView or the renderer, as note text is today. This closes the 32-SS3 reading that PDF and OCR text were searchable on the Hub only.

### PD-233 — The infinite canvas: our own engine on Yjs

The owner left the engine to me, with no compromise on quality and no cost. The choice is **our own engine**, `@dude/savesphere-canvas`, a framework-free package on the PD-220 ink engine.

**Rationale.**

- **tldraw** needs a paid licence key, or a watermark, for production use. That fails "no cost" for a public project.
- **Excalidraw** (MIT) is mature, but four things count against it:
  - its freehand ink is its own, without tilt and without `androidx.ink`, so canvas ink would look and feel different from note and PDF ink;
  - its scene model needs a Yjs adapter for offline additive merge;
  - it brings a React runtime into an Angular app and into the Android WebView;
  - live item cards would be custom embeds.
- **Our own engine** shares one stroke model, renderer, recognizer, lasso and wet layer with notes and PDFs, which gives the highest ink quality on every surface. Its cost is code, and the Milestone 966 spike gates it with numbers (PD-217).

**Dependencies.** Small MIT or CC0 building blocks only: `rbush` for spatial indexing and culling, and a fractional-index helper for z-order. Each is justified at its milestone.

**The model.** A `canvas` document (PD-218) holds a `Y.Map` of elements keyed by ID. Each element has a type, a transform, a fractional z-index, a style, data and an optional frame parent. The element types are:

- **`ink`**, as PD-219 strokes;
- **`text`**: rich text in a `Y.XmlFragment` per element, edited with a minimal Tiptap instance using the note schema's inline marks;
- **`shape`**: rectangle, ellipse, diamond, triangle and line, with a fill and a stroke;
- **`connector`**: an arrow bound to two elements, which follows them when they move;
- **`image`**: an attachment by SHA-256, with an optional ink overlay;
- **`card`** (PD-234);
- **`frame`**: a named region that groups its children and can be exported.

Concurrent edits merge by key, as ink does. A delete wins over a move.

**Interaction.**

- Infinite pan and zoom (10% to 800%), smooth on pen, touch and trackpad.
- Selection, multi-select, handles, rotation, snapping and alignment guides.
- Copy and paste between canvases.
- Keyboard shortcuts, plus a keyboard path to every element for accessibility.
- Undo and redo.
- Paper backgrounds (PD-223), shape snapping on canvas ink, and convert-to-text into a `text` element.

**Rendering.** Ink and shapes are drawn to a tiled 2D canvas, culled through `rbush`. Text and cards are positioned DOM layers, because they need real text input and live content. The performance budget is the PD-217 spike bar (5,000 elements, 60 frames per second on desktop, at least 50 on the S25 Ultra), enforced by a benchmark in the Track D suite.

**Surfaces.** The canvas works on every client. On Android it is a mode of the editor WebView bundle, with the PD-222 wet layer transformed into canvas space. Editing works wherever the note editor works, and ink follows PD-221.

**Export and the mirror.** A canvas exports to SVG and PNG (the whole canvas or one frame). In the mirror it is a read-only `<title>.canvas.svg` plus a JSON sidecar. The DUDE-format export carries the full document.

**Size.** A canvas document's ceiling is set by the Milestone 966 measurement. It may exceed the 4 MiB note ceiling only through a recorded PD-161 amendment for the `canvas` kind.

### PD-234 — Live item cards

- **What a card shows.** A card on a canvas references another item by ID; it never copies it. It shows the item's current title, a type icon, up to three tags, and either the first lines of the note or a thumbnail of an image or the first PDF page. It updates when the item syncs.
- **Using a card.**
  - Tapping or double-clicking opens the item.
  - A card is resizable, and a larger card shows more lines.
  - Placing a card creates a link from the canvas to the item, so the item shows the canvas as a backlink (the 32-SS2 links table).
  - Removing the last card for an item removes that link.
- **Edge cases.**
  - A trashed or deleted item shows a tombstone card: "Item deleted", with Restore while it is in the trash.
  - A vault item shows only "Vault item" until the vault is unlocked, and never shows a preview on Hub web without step-up.
- **Where the data comes from.**
  - **Hub web:** the items and search APIs.
  - **Desktop:** the Agent replica.
  - **Android:** the replica through the bridge, because the canvas WebView keeps `connect-src 'none'`.

  Previews are bounded (title, three tags, 300 characters or one thumbnail) and cached per session.
- **Adding cards.** By dragging an item from the list or search onto the canvas, from a "Add item card" picker, and from the command palette.

### PD-235 — New queue kinds, jobs, audit events, settings and dependencies

**Queue kinds.** Appended to `JOB_KINDS`:

- `ink.recognize`
- `ocr.page`
- `ocr.image`
- `samsung.recover-ink`
- `pdf.export-annotated`
- `recognition.backfill`

**Jobs.** `HUB_JOB_IDS` gains:

- `savesphere-recognition-sweep` (lost jobs and the stale ink records);
- `savesphere-recognition-backfill`.

**Audit events.** New closed `savesphere.*` events. Each carries identifiers and counts only, never content:

- `ink-recognized`
- `ocr-completed`, `ocr-failed`
- `recognition-backfill-started`, `recognition-backfill-completed`
- `annotated-copy-exported`
- `scan-captured`
- `canvas-created`
- `image-links-upgraded`
- `recognition-engine-changed`
- `handwriting-model-consent` (device-reported)

**Settings keys.**

- The recognition engine status, and the language (`en`).
- The recognition confidence threshold.
- The cloud provider (`none`), the cloud page cap and the per-item cloud exclusion.
- The "Draw with finger or mouse" toggle (`device` scope).
- The default pen tool and colour (`environment`).
- The ML Kit model consent (`device`).

**Data scope.** Ink, annotations and canvases are document content (`environment`). Wet-layer state is `local-only`.

**New dependencies,** each justified against the dependency philosophy at its milestone, with versions fixed by the spikes:

- `androidx.ink` (authoring, brush, strokes, rendering, geometry), View-based APIs, in `dude-devtools-ink`;
- `com.google.mlkit:digital-ink-recognition`;
- `com.google.android.gms:play-services-mlkit-document-scanner`;
- `pdfjs-dist` on the web and Android (already on the Hub);
- the export library, if pdf.js cannot write every annotation type (a maintained MIT `pdf-lib` fork);
- `tesseract.js-core` and the English model on the Hub;
- `rbush` and a fractional-index helper for the canvas;
- the WASM stroke core, if Milestone 963 chooses it.

**Android permissions.** None new. The scanner runs in Play services. The privacy test's exact permission and component allowlists are re-asserted against the real merged release manifest.

### PD-236 — Security suites

The track gates and the exit gate run these suites:

- **Originals-untouched suite.** Hash every PDF and image original before and after every annotation, export, OCR, recovery and backfill path.
- **Hostile-input suite.**
  - Malformed, recursive, encrypted and huge-page PDFs through the viewer, the export worker, the page renderer and the Samsung recovery.
  - Decompression-bomb and huge-dimension images through the helper and Tesseract, rejected by the header check before decoding.
  - Malformed stroke payloads over the Android bridge and the `recognizeInk` IPC, held to strict validators and bounds.
- **The vault-leak suite,** extended: no OCR, handwriting, annotation or card preview of a vault item reaches FTS, a replica's derived passages, a canvas card on Hub web without step-up, or the cloud slot.
- **Bridge and IPC.** Each new bridge message and the `recognizeInk` method have a fuzzed validator spec. The Android WebView bundles keep their CSP and lockdown, and `check:mobile` asserts it.
- **Confirmation boundaries.** "Show linked images inline" and "Re-run recognition" mutate content in bulk, so they follow the preview-then-confirm pattern with a confirmation-boundary spec.

### PD-237 — Closure: an automated gate, three physical device passes and the Samsung run

**The automated exit gate.**

- Ink merges additively offline across the Agent replica, Android and the Hub. Concurrent add, erase, partial erase and move on the same container converge with no loss and no duplicate.
- Annotation layers and canvases merge the same way.
- The originals-untouched suite passes.
- Every recognition path produces passages that search finds, on the Hub and on both replicas.
- The recognition corpus meets the thresholds set at Milestone 964.
- The hostile-input, vault-leak and bridge suites pass.
- The canvas performance benchmark passes.
- The audit of every 32-SS4 row of the as-built table passes.

**The physical passes** gate the closure of this phase. Each is a guided script in `PHASE32SS4_ACCEPTANCE.md`.

- **Galaxy S25 Ultra:**
  - ink latency and the handoff;
  - the S Pen button as eraser;
  - palm rejection;
  - the ML Kit model consent and handwriting recognition;
  - both scanner destinations;
  - PDF annotation and an annotated export opened in Samsung Notes;
  - a canvas with cards;
  - airplane-mode ink, then a merge with the desktop.
- **Galaxy Tab with S Pen:** the large-screen layout, the same ink and PDF checks, and the canvas performance.
- **A Windows pen device:**
  - desktop-app ink with pressure and tilt, the eraser end and the Windows recognizer;
  - Hub web ink in a browser with the same pen;
  - PDF annotation, and the annotated copy in Acrobat Reader and Edge;
  - the canvas.
- **The Samsung Notes run:** the owner's real exports through the fidelity pass, with counts recorded and no content.

The 32-SS3 owed passes still do not gate 32-SS4. Its "Blocking" passes keep their deadline, the 32-SS5 release checklist.

### PD-238 — As-built constraint resolutions

| As-built constraint | Resolution |
|---|---|
| A Yjs document is keyed by item; one body per item | PD-218: document kinds and `doc_id`; item-keyed routes stay as `note-body` aliases |
| `items.type` CHECK is `note\|file\|bookmark` | PD-218: one table rebuild adds `canvas` in all three stores |
| Hermes and Kotlin never run Yjs (PD-157, PD-173, PD-099) | PD-222: `androidx.ink` draws the wet stroke only; the WebView commits and merges |
| The editor schema has no image or ink node (PD-182 deferral) | PD-223: `inkBlock` and `image`, with the schema and bridge versions bumped together |
| No client renders PDFs; blobs are served download-only | PD-225: pdf.js on every client; the viewer fetches bytes and never navigates, and the serving rule is kept |
| Only file-item originals are extracted (PD-198 as built) | PD-230: note attachments are extracted and recognized too |
| No sweep re-queues lost extraction jobs | PD-230: `savesphere-recognition-sweep` |
| Derived passages are Hub-only; the replicas have none | PD-232: the replica feed carries derived passages, never for vault items |
| Derived artifacts are never trusted from a writer | PD-224: handwriting recognition is document content, not an artifact; Hub OCR stays a Hub artifact |
| PD-135 defers local versus cloud OCR to 32-SS5 | PD-229: local engines now, the cloud slot built empty; the adapter decision stays 32-SS5 |
| The Android permission and exported-component allowlists | PD-228 and PD-235: no new permission; any scanner component recorded as a security decision |
| Renderer-callable native methods are a closed allowlist | PD-224: `recognizeInk` added with validators, the preload and the fake bridge |
| The initial web bundle budget (PD-203) | Ink, PDF and canvas code loads lazily under `/savesphere` or behind `@defer` |
| CI emulators have no Play services | The scanner and ML Kit paths are covered by JVM tests and the "unavailable" path; device runs are physical passes (PD-237) |

### PD-239 — Inherited gaps

32-SS4 closes these inherited items:

- the `image` editor node (PD-182);
- OCR, handwriting recognition and the "awaiting text recognition" backfill (PD-198);
- the missing extraction sweep;
- note-attachment extraction;
- replica search over derived text.

These stay open and are recorded again at Milestone 997:

- `FLAG_SECURE` on the Android vault screens;
- a desktop vault IPC;
- purge on the desktop;
- the bundle warning budget;
- the desktop and Android inbox views (32-SS3 follow-ups);
- transcription (32-SS5).

## Milestone map

Planned at Milestone 962. Gates are marked ⟂ and run roughly every four commits. Work is executed in small chunks by fresh subagents, with gates batched by the orchestrator.

| Milestones | Work |
|---|---|
| 962 | Decisions and docs first: PD-217 to PD-239. Amendments to PD-127, PD-129, PD-132, PD-135 and PD-161 (program), PD-182 and PD-198 (32-SS3, and the "transcription backfill" correction), and the "Open items" entries for the canvas and the OCR and handwriting engines. Also ROADMAP, DECISION_LOG, DELIVERY_HISTORY, SAVESPHERE_ARCHITECTURE (ink, PDF-layer and canvas proposals marked decided; the search kinds), SAVESPHERE_PRODUCT_SPEC, CAPTURE_AND_IMPORT (Samsung is a `file` item) and SECURITY_ARCHITECTURE (Play services scanner, ML Kit model download) |
| 963 | **Spike:** ink: the `androidx.ink` wet layer over the WebView and the handoff, Windows Pointer Events latency in Electron, the stroke codec and size measurements, the WASM stroke core versus a TypeScript port |
| 964 | **Spike:** recognition: the Windows OCR and ink recognizer helper under the Hub service account, Tesseract WASM in the SEA and Docker, ML Kit Digital Ink, Samsung vector recovery, the English corpus figures |
| 965 | **Spike:** PDF and scanner: pdf.js in the locked Android WebView with 50 MB delivery, anchors, the export library round-trip in three viewers, the ML Kit scanner module and its no-Play-services path |
| 966 ⟂ | **Spike:** canvas: the engine prototype's 5,000-element benchmark, offline merge, text elements with IME; the go/no-go record |
| **Track A** | |
| 967 | Document kinds and `doc_id`: `savesphere.db` 0026 (items rebuild with `canvas`, `docs` kind) and 0027 (annotation layers, recognition tables); replica version 3; Android `MOBILE_SCHEMA_VERSION` 4; routes and replica sync by `doc_id`; contracts, api-client parity, backup classification, data-scope entries |
| 968 | `@dude/savesphere-ink`: stroke model, codec, `Y.Map` store with erase, partial erase and transform, merge and size tests, brushes, hit testing, the renderer chosen at 963, shape fitting |
| 969 | Editor schema version 2: `inkBlock` and `image` nodes, block IDs, the bridge protocol bump, the "Update DUDE" read-only fallback, Markdown export (SVG sidecars), mirror read-only ink, `applyMarkdownEdit` and `mergeText3` opaque blocks |
| 970 ⟂ | Web and Electron ink authoring: Pointer Events, the `desynchronized` canvas, coalesced and predicted events, pen detection and the finger or mouse toggle, tools, palm rejection, undo, paper backgrounds, shape snapping; the view-only renderer everywhere |
| 971 | Android `dude-devtools-ink`: the `InProgressStrokesView` overlay, rect sync, stroke commit and handoff, S Pen button, tool palette; Kotlin unit tests; the privacy test re-asserted |
| 972 | The `image` node end to end: paste and drop on web and desktop, Android "Add image" and "Add file" on the note screen through the streaming transport, blob loading through the bridge, ink over images, "Show linked images inline" with preview and confirm |
| 973 | Write-time recognition: the in-document record, `windows-sys` `recognizeInk` (allowlist, validators, preload, fake bridge), ML Kit Digital Ink with the consent prompt, `ink` passages from the materializer and the replicas, the Hub `ink.recognize` fallback job |
| 974 | Convert to text; search results for `ink` hits with jump-to-block |
| 975 ⟂ | Track A suites: the offline additive-merge matrix (Agent replica, Android, Hub web), size ceilings, schema-version compatibility, ink vault-leak cases, bridge and IPC fuzzing, a Maestro ink flow (device run owed to PD-237) |
| **Track B** | |
| 976 | The annotation layer: `pdf-annotations` documents, the layer map, anchors and quads, comment and text-box models, routes and sync, `annotation` passages |
| 977 | `@dude/savesphere-pdf` viewer on web and Electron: lazy pdf.js and worker chunk, virtualization, text layer, find, zoom and rotate, the page outline panel, preview-background framing, authenticated byte fetch |
| 978 | Annotation tools: text markup, comments, text boxes, ink, eraser and lasso; view-only without a pen |
| 979 ⟂ | Android `assets/savesphere-pdf` bundle with the lockdown, byte delivery from the spike, the ink wet layer on PDF pages |
| 980 | "Export annotated copy": the `pdf.export-annotated` worker job, real annotations plus "Flatten", the new linked item, error codes |
| 981 | Android `dude-devtools-scanner`: ML Kit scanner, the destination sheet (new PDF item through the capture queue, or image pages into the open note), the offline pending images, the no-Play-services path, the manifest and privacy-test update |
| 982 ⟂ | Track B suites: originals untouched, offline annotation merge, export parse-back, hostile PDFs, scanner queue replay |
| **Track C** | |
| 983 | The recognition framework: processors and versions, engine selector, confidence, provenance, `ocr.*` queue kinds, the empty cloud-provider slot and its settings, vault exclusion, settings UI |
| 984 | `native/dude-recognizer` helper (`Windows.Media.Ocr`, the ink recognizer, WIC decode with limits), Hub spawn and sandbox, SEA and WinSW packaging |
| 985 | Tesseract WASM fallback in the worker pool, the English model, the Docker image, the engine status report |
| 986 ⟂ | OCR coverage: images, scans, pages without a text layer, note attachments (the PD-198 amendment); `ocr` passages; low-confidence marking; the badge removal; the backfill job and the recognition sweep |
| 987 | Samsung Notes fidelity: vector recovery into strokes (if go), ink recognition of the recovered strokes, the render-check harness, the badge outcomes |
| 988 | Replica derived passages in the feed (Agent and Android FTS), search results "found in" with page and region jump |
| 989 ⟂ | Track C suites: corpus thresholds, hostile images through the helper and Tesseract, vault-leak cases for every recognition path, backfill idempotence |
| **Track D** | |
| 990 | `@dude/savesphere-canvas` core: element model, fractional z-order, transforms, `rbush` culling, merge, frames, connectors' bindings; canvas creation; SVG and PNG export; mirror sidecar; DUDE-format export |
| 991 | The renderer and interaction: pan and zoom, selection, handles, rotation, guides, multi-select, keyboard access, undo; text elements and shapes |
| 992 ⟂ | Ink on the canvas (the shared engine, the Android wet layer in canvas space), images on the canvas, convert-to-text into text elements |
| 993 | Live item cards: previews per surface, backlinks, tombstones, vault rules, the picker and drag-to-canvas |
| 994 | The canvas on every surface: Android editor-bundle mode, Electron, Hub web; canvas lists, search hits on canvas text and ink |
| 995 ⟂ | Track D suites: the offline canvas merge matrix, the 5,000-element benchmark, size ceilings, card vault cases |
| 996 | Exit suites: the vault-leak extension, the as-built constraint audit, the full offline-replay matrix including ink, annotations and scans, the bundle budgets |
| 997 ⟂ | As-built docs, the summary in this document, `PHASE32SS4_ACCEPTANCE.md` (the three physical passes and the Samsung run), the final gate record |

## Planned structure

Recorded at Milestone 962 as the plan to build against. The as-built summary will confirm or correct each item.

**Routes.**

- Under `/api/v1/savesphere/`:
  - documents by `doc_id` (the WebSocket and the replica update routes, with item-keyed aliases);
  - `canvases` (create);
  - annotation layers (open or create for an attachment, list);
  - `exports/annotated` (start, status);
  - recognition (status, "Re-run recognition", the backfill trigger, engine status);
  - "Show linked images inline" (preview, apply);
  - settings.

Every route has TypeBox schemas, a typed `@dude/api-client` method with its parity entry, a route-gating entry and a closed audit event.

**Packages and code.**

- `@dude/savesphere-ink`: the stroke model, codec, store, brushes, renderer, hit testing and shape fitting.
- `@dude/savesphere-pdf`: the viewer, the annotation layer model and the anchors.
- `@dude/savesphere-canvas`: the element model, the engine and the cards' data interface.
- `@dude/savesphere-doc`: the `inkBlock` and `image` nodes in the Yjs schema, the document kinds and the Markdown export of ink and images.
- `@dude/savesphere-editor`: the node views, the ink tools and the WebView bundle build. Android gains a PDF bundle and a canvas mode.
- Hub: `apps/hub/src/savesphere/recognition/`, `…/annotations/`, `…/canvas/` and `…/export-annotated/`.
- Native: `native/dude-recognizer/` (Hub, C++/WinRT), and `native/windows-sys` `recognizeInk` (desktop).
- Android: `apps/mobile/modules/dude-devtools-ink/` and `…/dude-devtools-scanner/` (Kotlin, local Expo modules); `apps/mobile/assets/savesphere-pdf/`.
- Web: `apps/web/src/app/shell/savesphere/ink/`, `…/pdf-viewer/` and `…/canvas/`, all lazy.

**Storage migrations.**

| Store | Planned |
|---|---|
| `savesphere.db` | 0026 (items rebuild with `canvas`; `docs.kind` and `doc_id`), 0027 (`pdf_annotation_layers`, recognition state) |
| Desktop replica `savesphere-replica.db` | version 3 (the same rebuild, document kinds, derived passages) |
| Android `dude-devtools-mobile.db` | `MOBILE_SCHEMA_VERSION` 4 (the same rebuild, document kinds, derived passages) |

**Tests.**

- Vitest:
  - the stroke codec round-trip and size;
  - the merge matrices for strokes, annotations and canvas elements;
  - shape fitting;
  - anchors;
  - the schema-v2 Markdown round-trip;
  - the image-link upgrade;
  - the canvas engine units.
- Hub specs:
  - every route contract;
  - the recognition jobs on fixture images and PDFs;
  - the export parse-back;
  - the originals-untouched, hostile-input and vault-leak suites.
- Route gating, api-client parity and backup classification for 0026 and 0027.
- Electron specs: the `recognizeInk` IPC validators and the desktop document-kind replica.
- `test:high-consequence`: confirmation-boundary specs for the bulk image-link upgrade and "Re-run recognition".
- Mobile: pure-node mobile tests, JVM tests for both Kotlin modules (the stroke conversion, the scanner result handling, the "unavailable" path), `check:mobile`, the privacy test, and Maestro ink, PDF and canvas flows (device runs owed to the physical passes).
- `e2e/hub`: ink and annotation on Hub web with synthetic pen pointer events.
- A canvas benchmark spec with the PD-233 budget.

## Deviations and implementation notes

Per-milestone entries are added here as the milestones land, newest at the bottom, in the 32-SS3 format.

### Milestone 962 — decisions and docs

Documentation only. No code, generated file or gate was touched. This milestone records PD-217 to PD-239 and amends the program documents where they would otherwise state something these decisions replace. Files amended:

- [`PHASE32SS_PLAN.md`](PHASE32SS_PLAN.md): the status line, dated amendment notes on PD-127 (the Kotlin modules `dude-devtools-ink` and `dude-devtools-scanner`), PD-129 (ink on any pen-capable surface including Hub web, `inkBlock` hybrid notes, the layer and export, the canvas engine), PD-132 (the Samsung fidelity pass and vector recovery) and PD-135 (local OCR and handwriting engines and an empty cloud slot; the adapter stays 32-SS5), the dated PD-140 scope entry of 2026-12-10 with its out-of-scope list (including "Edit as ink" for recovered Samsung strokes as a later candidate), the 32-SS4 phase-map row, the open-items list (the canvas engine and the OCR and handwriting engines resolved with strike-through; the transcription engine and the `.sdocx` parser stay open or stretch), eight added rows and one extended row of the as-built constraints table that name PD-238 resolutions, and a dated deviations note.
- [`PHASE32SS2_PLAN.md`](PHASE32SS2_PLAN.md): amendment notes on PD-156 (`canvas` joins the item types, PD-218), PD-158 (documents keyed by `doc_id` and kind, replica feeds carry Hub-computed derived passages), PD-161 (ink counts against the ceilings, PD-219; a canvas ceiling only by recorded amendment, PD-233), PD-168 (the closed passage kinds `ink`, `ocr` and `annotation`, PD-232) and PD-169 (replica document kinds and derived passages).
- [`PHASE32SS3_PLAN.md`](PHASE32SS3_PLAN.md): amendment notes on PD-182 (the `image` node deferral is closed by PD-223) and PD-198 (local OCR and handwriting recognition, note attachments now extracted, PD-229 and PD-230), a correction of the out-of-scope line, and the correction of the "Inherited by 32-SS4" paragraph: **transcription is 32-SS5, not 32-SS4**.
- [`ROADMAP.md`](ROADMAP.md): the 32-SS4 section (planned with decisions recorded, Milestones 962 to 997 in four spikes and four tracks, the scope refinements and the physical-pass gate), the status-table rows and every "32-SS4 is next" pointer now saying in progress.
- [`DECISION_LOG.md`](../history/DECISION_LOG.md): index-row notes for PD-127, PD-129, PD-132, PD-135, PD-140, PD-156, PD-161, PD-182 and PD-198, and a Phase 32-SS4 implementation decisions section listing PD-217 to PD-239.
- [`DELIVERY_HISTORY.md`](../history/DELIVERY_HISTORY.md): a Phase 32-SS4 section with a Milestone 962 entry, and an update of the stale 2026-10-25 positioning note.
- [`DUDE_PRD.md`](../DUDE_PRD.md) and the root `AGENTS.md`: the 32-SS4 status pointers (the PRD's stale "32-DX is next" status also corrected). The root `README.md` has no phase status and is unchanged.
- The SaveSphere documents ([`README.md`](../savesphere/README.md), [`SAVESPHERE_ARCHITECTURE.md`](../savesphere/SAVESPHERE_ARCHITECTURE.md), [`SAVESPHERE_PRODUCT_SPEC.md`](../savesphere/SAVESPHERE_PRODUCT_SPEC.md), [`CAPTURE_AND_IMPORT.md`](../savesphere/CAPTURE_AND_IMPORT.md)), the architecture documents ([`SECURITY_ARCHITECTURE.md`](../architecture/SECURITY_ARCHITECTURE.md), [`DATA_SYNC_ARCHITECTURE.md`](../architecture/DATA_SYNC_ARCHITECTURE.md), [`SYSTEM_ARCHITECTURE.md`](../architecture/SYSTEM_ARCHITECTURE.md)), [`DESKTOP.md`](../DESKTOP.md) and `apps/desktop/AGENTS.md` (the `recognizeInk` pointer; `apps/mobile/AGENTS.md` and `apps/hub/AGENTS.md` needed no change): the ink, PDF and canvas proposals marked decided, the search kinds, the Samsung Notes item as a `file` item, the Play services scanner and the ML Kit model download disclosure, and the `recognizeInk` pointer.
