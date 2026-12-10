# Phase 32-DX implementation decisions

Status: **decisions recorded at Milestone 925 on 2026-12-09; the phase is built at Milestones 925–941; the outward-facing steps (the repository rename B4 and the repository settings F7) were done on 2026-12-10 with the owner's approval; the phase is pushed and live at `dudetools.top`, and Milestone 960 removed the public pages' layout shift.** Apart from the "As built (Milestones 926–928)" subsection under [PD-211](#pd-211--rename-everything-to-dude-devtools-with-no-migrations) and the [As built (Milestones 925–941)](#as-built-milestones-925941) section, nothing in this document is an as-built claim: every other statement about code, counts and files describes the state measured when the phase was planned. Where they differ, the as-built section wins. The automated evidence, the gate record and the owner's steps are in [Phase 32-DX acceptance](PHASE32DX_ACCEPTANCE.md). Decisions PD-205 to PD-216 govern Phase 32-DX, Discoverability and Public Presence:

- the phase's place in the sequence;
- the public domain and hosting;
- crawlable pages through Angular prerender;
- which tools get public pages, and how their copy is written;
- the landing route in every host and the shell exception it needs;
- the rename to DUDE-DevTools;
- the amended product boundary for public pages;
- the repository storefront, releases and packaging;
- the deferral of Microsoft Store listing and code signing;
- assets and outreach.

The decisions follow owner Q&A on 2026-12-09, after a review of the as-built web build, the README and the release pipeline. The [ROADMAP 32-DX entry](ROADMAP.md#phase-32-dx) sets the scope and exit gate. The program decisions PD-116 to PD-140 ([SaveSphere program decisions](PHASE32SS_PLAN.md)) are unchanged; PD-117 (the sequence of the SaveSphere phases) is amended only in that 32-DX is inserted between 32-SS3 and 32-SS4 (PD-205).

**Why this phase exists.** DUDE has 334 tools, an offline PWA and a Windows app, but it presents itself as an engineering project, and nothing outside the app can find it. The blockers measured at planning time:

- The web build is a pure client SPA. There is no server rendering or prerender, `<noscript>` says only "enable JavaScript", the title is identical on every route, and there is no canonical URL, sitemap, `robots.txt` or JSON-LD.
- Deep links return HTTP 404. `apps/web/public/404.html` uses the spa-github-pages redirect trick, so every `/DUDE/tools/<id>` answers 404 and redirects in JavaScript. Crawlers also ignore a `robots.txt` served under `/DUDE/`.
- `README.md` is 687 lines. It leads with SaveSphere and Phase 31 vocabulary. It has no download button on the first screen, no screenshot or GIF, no comparison section, and no `CONTRIBUTING.md` or issue templates.
- Several documents still say the Windows release includes an MSIX/appx package. It does not: the appx target was dropped in Phase 31C ([PD-025](../history/DECISION_LOG.md#phase-31c-implementation-decisions)) and `electron-builder.yml` builds only an NSIS installer. Milestone 925 corrects those statements.
- Every `master` push creates a draft release (`v2.0.<commit-count>`) with an empty body. The installer is unsigned, and there is no WinGet or Scoop manifest.

**Out of scope here** (new scope needs a dated PD-140 entry): advertising, analytics or tracking of any kind; an account wall or sign-in for public pages; a blog, articles or other content pages beyond the landing, browse, category, `/desktop` and per-tool pages; server-side rendering of the application itself (the tool UIs never run on a server); a DUDE-operated hosted service; Microsoft Store listing and code signing (PD-215); any outreach posting done by an agent (PD-216); per-tool pages for desktop-only tools (PD-208).

**Owner Q&A, 2026-12-09 (locked):**

| Question | Answer |
|---|---|
| Domain | `dudetools.top`, already purchased, on GitHub Pages; the github.io site is retired |
| Crawlability | Angular prerender (`@angular/ssr`, static output) |
| Page scope | Web-capable tools only, with a small allow-list for partly usable ones |
| Page copy | An optional literal-only `seo` manifest field, hand-written for about 40 top tools, derived for the rest |
| Routing | A landing route in every host; the Deck moves to `/app` (option C) |
| Sequencing | A new phase 32-DX right after 32-SS3 closes |
| Name | Everything renamed to DUDE-DevTools, with no migrations |
| Repository | A landing-page README, a docs split, contribution files and templates |
| Releases | Human-readable release notes, a public changelog, unsigned Scoop and WinGet |
| Store and signing | Deferred entirely |
| Assets | Browser-automation screenshots and a demo GIF; social images generated from the SVG brand assets; outreach as a checklist only |

## Decisions

### PD-205 — Sequencing: Phase 32-DX runs after 32-SS3 and before 32-SS4

*Decided 2026-12-09.* Phase 32-DX is inserted between 32-SS3 and 32-SS4. It keeps its own label, as the SaveSphere phases and 31A to 31J did, so that no existing identifier changes: 32-SS4 to 32-SS6 keep their names and numbering (their milestones are not assigned yet), and Phase 32 and later keep theirs. The program sequence becomes **31J → 32-SS1 → 32-SS2 → 32-SS3 → 32-DX → 32-SS4 → 32-SS5 → 32-SS6 → Phase 32**. The Phase 32 entry gate (PD-117) is unchanged and does not wait on 32-DX beyond its place in the sequence.

Execution starts only now that 32-SS3 has closed (Milestone 924, 2026-12-12). The rename (PD-211) touches thousands of files and must not collide with in-flight SaveSphere work. The 32-SS3 owed passes do not gate 32-DX (PD-201). Maintenance, regression and security fixes to shipped work remain permitted throughout.

### PD-206 — The public domain is `dudetools.top` on GitHub Pages; the github.io site is retired

*Decided 2026-12-09.* The public web build is served from `https://dudetools.top` by GitHub Pages, with a `CNAME` file in the deployed output. Production `baseHref` becomes `/`. Once a custom domain is set, GitHub redirects the old `github.io` address to it; that redirect is the intended end state, because the old address cannot be unpublished while a custom domain is set.

The change of origin resets all web storage (IndexedDB, local storage, the service worker caches). This is accepted: there is a single user and a clean install is assumed. There is no export, import or bridge for the old origin's data.

The spa-github-pages redirect trick is removed. `404.html` becomes a copy of the application shell, served for routes that are not prerendered, and the redirect script in `index.html` goes. The web manifest changes to `id` and `scope` on the new origin and `start_url` `/app` (PD-210). The domain serves only the public static web build; it does not change where an owner's Hub is served (a Hub stays on the owner's own domain and keeps its own web build).

The owner performs the DNS and repository-settings steps (see [Manual steps only the owner can do](#manual-steps-only-the-owner-can-do)). A runbook for them is a Track C deliverable.

### PD-207 — Crawlability: Angular static prerender with an SEO shell, behind a go/no-go spike

*Decided 2026-12-09.* Public pages are produced by Angular's prerender (`@angular/ssr`, static output), configured as a web-production-only build target. The Electron, Hub and Android builds are unchanged.

Many tool UIs use browser-only APIs (workers, canvas, IndexedDB), so no tool component runs on the server. On the server, a tool route renders an **SEO shell**: the title, description, a short how-to, related-tool links and a "Loading tool…" mount point. The real tool loads client-side after hydration (`@defer` or `afterNextRender`).

The first milestone of Track D is a timeboxed spike with a recorded go/no-go. It prerenders the landing page and three tool routes and checks the SEO shell, hydration and the offline budget. **If the spike fails**, the fallback is a registry-driven static HTML generator in `scripts/` that emits the same pages; the failure is recorded and not worked around inside the Angular build. Per-route titles, meta descriptions, canonical URLs (`https://dudetools.top/...`), Open Graph and Twitter tags and JSON-LD come from a `SeoService` and a custom `TitleStrategy`, fed through the already registry-generated `buildToolRoutes()`, so no per-tool shell edit is needed. JSON-LD is `WebSite` plus `Organization` on the landing page and `WebApplication` (price 0) plus `BreadcrumbList` per tool; `FAQPage` is emitted only where a tool has FAQ copy. No ratings, reviews or other unverifiable claims are emitted.

Prerendered HTML must not enter the service worker's precache: the offline cache budget (`scripts/check-cache-budget.mjs`) and the offline map must hold.

### PD-208 — Public pages cover web-capable tools only; desktop-only tools get one `/desktop` page

*Decided 2026-12-09.* A tool gets a public page when it works in the web build: 273 of the 334 tools at planning time (the filter is generated from the registry, so the count follows it). Tools whose manifest declares the `web` platform capability `unavailable` get no per-tool page. A small allow-list overrides that for tools that are partly usable on the web (`regex`, `markdown-workspace`, `git-diff`, `hash-manifest`, `html-preview` at planning time); the allow-list lives in the SEO generator's input and a tool on it is labeled with what the web build can and cannot do.

Desktop-only tools do not get pages of their own. A single `/desktop` page covers the Windows download, the SmartScreen instructions for the unsigned installer (PD-215), the list of desktop-only tools by category, and the Windows-diagnostics queries (for example port lookup and folder size). The other public pages are the landing page, `/tools` browse, and the eight category pages from the closed `ToolCategory` set. No ninth category is created for SEO.

### PD-209 — Page copy: an optional literal-only `seo` manifest field, derived by default

*Decided 2026-12-09.* `ToolMetadata` gains an optional `seo` field (`headline?`, `intro?`, `steps?`, `faq?`). It is literal-only because `scripts/tool-manifests.mjs` reads manifests through the TypeScript AST. About 40 high-intent tools get hand-written copy, chosen by search intent (JSON, JWT, regex, Base64, SQL, YAML and JSON conversion, diff, hashing, UUID, cron, timestamps, URL encoding, color, Markdown and similar). Every other page derives its copy from the title, description, keywords and input/output description, in a template, and is labeled as derived in the generator's report.

A new `scripts/generate-seo.mjs` joins the `generate:registry` chain and the `check-generator-freshness.mjs` outputs. It is deterministic (no timestamps), reuses `readManifests()` and writes the prerender routes file, `sitemap.xml`, `robots.txt` (with a `Sitemap:` line), the in-scope filter and the copy fallbacks. Adding or changing a tool still never requires a shell or core edit: the `seo` field is part of the tool's own manifest, and `ADDING_A_TOOL.md` documents it as optional.

Derived pages are thin content by nature. If Search Console reports thin-content problems they may be marked `noindex`; that is a later, evidence-based decision, not part of this one.

### PD-210 — Routing: a landing route in every host; the Deck moves to `/app`; a documented shell exception

*Decided 2026-12-09 (owner's option C).* `''` becomes the landing page and the Deck moves to `/app`. Electron, the Hub web build and the Android app never show the landing page: a `landingRedirectGuard` redirects `/` to `/app` on each of them and on a standalone installed PWA, reusing the existing host-detection services. The installed PWA's `start_url` is `/app`. Internal `routerLink="/"` and "home" links, the command palette, the deep-link guard, the Hub `index.hub.html` path and the end-to-end route specs are updated with it.

**Shell exception.** `apps/web/src/app/core/routing/app.routes.ts` gets a documented, one-time shell exception for the landing route and the `app` route, noted in `apps/web/src/app/shell/AGENTS.md`. This is the only core or shell edit the phase makes for routing. It is a structural change to what `/` is, not a per-tool change, so it does not breach the rule that adding or changing a tool never edits the shell; every later page (category, tool, `/desktop`) is generated from the registry.

The landing page ([Track E](#track-e-landing-and-routing)) states the product plainly and carries only theme tokens for color (no raw palette colors) and must pass `check-theme-contrast.mjs` in every theme and contrast mode.

### PD-211 — Rename: everything to DUDE-DevTools, with no migrations

*Decided 2026-12-09.* The product is renamed **DUDE-DevTools**. The rename covers the repository, the product name, the `@dude/*` package scope, the Electron `appId` and `productName`, the installer file name, the custom protocol, the userData folder, storage and key prefixes, the Hub service and WinSW names, the Android package and Expo module names, URLs and documentation. In user-visible text, "DUDE" becomes "DUDE-DevTools". The wordmark SVG may keep "DUDE" with a "DevTools" lockup. The tagline "Developer Utility Dashboard Engine" is retired. Tool IDs stay stable (they are persisted keys).

No storage, protocol or service migration is written, and no old name stays working beside the new one: a clean install is assumed (single user). The rename is a one-off scripted codemod with an explicit replacement map and a dry-run report first (`scripts/rename-product.mjs`), and it is guarded afterwards by `scripts/check-stale-names.mjs` in `npm run lint`, which fails on any remaining old name or URL outside `node_modules`, resolved lockfile entries and `.git`. Historical records (the delivery history and the acceptance documents) describe what happened under the old name and are not rewritten; the dry-run report decides how the guard treats them, and the decision is recorded when Track B runs.

Documents written before Track B (Milestone 925 and earlier) used the name "DUDE"; historical records keep it. Renaming the GitHub repository is outward-facing: the owner approves it when Track B reaches that step (see [Manual steps only the owner can do](#manual-steps-only-the-owner-can-do)).

#### As built (Milestones 926–928)

**Codemod and guard.** `scripts/rename-product.mjs` (Milestone 926, dry-run only; applied at Milestone 927) carries the explicit replacement map; `scripts/check-stale-names.mjs` fails `npm run lint` on any stale old-name identifier in a tracked text file or tracked path. Milestone 928 updated the living documentation.

**Renamed.**

- npm scope `@dude/*` to `@dude-devtools/*`; repository URL `github.com/arahman200165/DUDE-DevTools` (the GitHub repository was renamed on 2026-12-10, see below).
- Electron `appId` `top.dudetools` and `productName` `DUDE-DevTools`, so the executable is `DUDE-DevTools.exe`, the installer is `DUDE-DevTools-Setup-<version>.exe`, the Start-menu shortcut is `DUDE-DevTools.lnk` and the Apps & Features entry is "DUDE-DevTools".
- Protocols and schemes: `dude-devtools://`, `web+dudedevtools` and the renderer scheme `dude-devtools-app`; storage namespace `dude-devtools:v1`.
- Hub: `dude-devtools-hub(.exe)`, the Windows service `DudeDevToolsHub` (display name "DUDE-DevTools Hub"), the installer `DUDE-DevTools-Hub-Setup.exe`, install directory `%ProgramFiles%\DUDE-DevTools Hub`, data directory `%ProgramData%\DUDE-DevTools\Hub`, registry key `HKLM\Software\DUDE-DevTools\Hub`, firewall rules "DUDE-DevTools Hub (LAN)", "(Public)" and "(ACME http-01)", the database `dude-devtools.db` and the cloud backup folder "DUDE-DevTools Hub backups".
- Device Agent: `dude-devtools-agent(.exe)`, the sign-in Run value `DUDEDevToolsDeviceAgent` and the scheduled-task folder `DUDE-DevTools\Device Agent <hash>`; userData `%APPDATA%\DUDE-DevTools`.
- Android: application ID `top.dudetools.preview`, display name "DUDE-DevTools Preview", artifacts `DUDE-DevTools-Preview-<version>.apk` and `.aab`, and the Expo module names.
- The Angular build directory `dist/dude-devtools`, the tagline "Developer Utility Dashboard Engine" (retired), and the bare word "DUDE" in code and user-visible strings (the page title, installer and dialog text), which becomes "DUDE-DevTools".

**Deliberately kept.** These are internal, not user-visible, or protocol and format identifiers whose rename would only break compatibility for nothing: the IPC channels `dude:<channel>` and the `window.dude` preload bridge; the CSS variables `--dude-*` and the `dude-*` utility classes; `Dude*` TypeScript identifiers; `DUDE_*` environment variables; the HTTP headers `x-dude-*` and the `__Host-dude_session` cookie; the file and wire formats `.dudebackup`, `dude-bundle`, `dude-theme` and `dude-pair:v*`; crypto domain-separation strings and the `DUDEBKUP` magic; the `'dude'` change-kind literal; the `/DUDE/` GitHub Pages base path (Track C replaces it with the custom domain); test vectors and TLS fixtures; the document file name `docs/DUDE_PRD.md` and the brand asset file names.

**Guard exclusions.** The guard and the codemod skip the historical records: `docs/history/**`, `docs/delivery/PHASE*.md`, `docs/delivery/spikes/**`, `scripts/prd-audit/**` and the TLS fixtures. The history is therefore not rewritten, which resolves the open question above (how the guard treats historical records): they describe what happened under the old name and keep it.

**Documentation policy.** The codemod renamed the bare word "DUDE" in code only, not in Markdown. In living documentation "DUDE" remains acceptable as the short form in internal and engineering prose (headings keep their text so their anchors keep working), and the first mention in the README, `AGENTS.md`, the PRD and the product specification reads "DUDE-DevTools (DUDE for short)". Identifiers (file names, executable names, install and data paths, registry keys, service, display and firewall-rule names) must match the code, and `docs/WINDOWS_SETUP.md`, which is end-user text, uses the full name throughout.

**Owner-visible consequences of the clean install.** No migration exists, so a new userData folder (`%APPDATA%\DUDE-DevTools`) and a new Hub data folder (`%ProgramData%\DUDE-DevTools\Hub`) start empty; the new protocol registration does not take over the old one; the old desktop app and the old Hub service (`DudeHub`, "DUDE Hub") must be uninstalled manually; and the Android package `top.dudetools.preview` installs side by side with the old `...dude.preview` package. The GitHub repository rename (B4) was done on 2026-12-10 with the owner's approval.

### PD-212 — Product boundary amended: public landing, category and tool pages are in scope

*Decided 2026-12-09.* The PRD's "Dense over decorative" principle said DUDE "is a working developer surface, not a marketing site", and the product spec listed SEO-heavy content pages as unscheduled and non-core. Both are amended. Public pages whose purpose is discoverability (the landing page, `/tools`, the category pages, `/desktop` and one page per web-capable tool) are in scope from Phase 32-DX. The workbench remains the product, and the application surface stays dense.

The ceiling stays explicit: no advertising, no analytics or tracking, no account wall, no pop-ups or interstitials, no fabricated ratings or testimonials, and no content-marketing pages such as a blog or articles. Any comparison with other tools (DevToys, IT-Tools, DevUtils) is factual, verified against those projects' own documentation at the time of writing and dated on the page. Privacy claims must remain true of the shipped build.

### PD-213 — Repository storefront: a landing-page README, a docs split and contribution files

*Decided 2026-12-09.* `README.md` is rewritten as a landing page: hero, badges, Try Online and Download buttons on the first screen, the value props, screenshots, a factual comparison, a short install section and a link grid. Architecture, the phase narrative, the tech stack, the Hub, Android, deployment and PWA detail move into `docs/` (the existing architecture documents, plus new `docs/TOOLS.md`, `docs/DESKTOP.md` and `docs/DEVELOPMENT.md`). `scripts/generate-readme-tools.mjs` is retargeted so the long tool table and the capability matrix generate into `docs/`, and the README keeps only a generated tool count and category summary. The generated `SECURITY.md` is unchanged.

The repository also gains `CONTRIBUTING.md` (pointing at `ADDING_A_TOOL.md`), `CODE_OF_CONDUCT.md`, issue templates (bug, tool request, and a `config.yml` pointing to Discussions) and a pull request template. Milestone 925 makes only minimal corrections to the README's stale installer claims; the rewrite is Track F.

The project's own working conventions are unchanged for the owner (milestone commits straight to `master`). `CONTRIBUTING.md` describes how outside contributors propose changes and does not alter the owner's workflow.

### PD-214 — Releases: generated release notes, a public changelog, unsigned Scoop and WinGet

*Decided 2026-12-09.* A script generates the release body from the `Milestone N:` commits since the previous tag (an alpha notice, the Windows install and SmartScreen steps, checksums, and the Scoop and WinGet commands). The `publish` job in `ci.yml` passes it with `--notes-file`. Releases stay drafts for manual publishing, and a generated public `CHANGELOG.md` is added.

A Scoop bucket (a manifest with `checkver` and `autoupdate`, and a silent NSIS install) and a WinGet manifest set ship with the installer **unsigned**, with an optional automation step that needs a personal access token secret and does nothing without it. *Amended 2026-12-10 (Milestone 953):* the manifests are not committed per release. The repository keeps templates at version `0.0.0`; the `publish` job generates the Scoop and WinGet manifests for each build and attaches them to the release, Scoop installs from the latest published release's manifest, and `wingetcreate` submits each published release, the first (new-package) submission included, in place of `winget-releaser` and a manual first submission. Both depend on a public release and on the renamed installer file name, so they run after Track B. Neither changes the installer's behavior; the SmartScreen warning for an unsigned installer is documented, not hidden.

### PD-215 — Microsoft Store listing and code signing are deferred entirely

*Decided 2026-12-09.* Microsoft Store listing, MSIX/appx packaging for the Store, and Authenticode code signing of the installer are **deferred entirely**. They are not part of Phase 32-DX and are not scheduled: the roadmap records a single paragraph under its deferred items. The owner chose to defer them. Technically, an MSIX package virtualizes `AppData`, which would split the resident Agent's store from the app's (the reason the appx target was dropped, [PD-025](../history/DECISION_LOG.md#phase-31c-implementation-decisions)), so a Store package is not a packaging switch.

The shipped state is: one NSIS installer built by `electron-builder.yml`, unsigned, distributed through GitHub Releases, Scoop and WinGet (PD-214). Milestone 925 corrects the documents that claimed MSIX/appx or "prepared Microsoft Store packaging" (README, PRD, product spec and the release document) to say so. Reopening this decision needs a dated entry that names the certificate or Store account, and re-checks the `AppData` virtualization problem.

### PD-216 — Assets and outreach: automated generation, owner-supplied desktop screenshot, an outreach checklist only

*Decided 2026-12-09.* A script (`scripts/generate-social-preview.mjs`, using the Playwright already in the repository) renders the 1280 by 640 repository social preview and the 1200 by 630 `og-image.png` from the SVG brand assets, with the tool count read from the registry. Themed screenshots and a demo GIF of about 30 seconds are captured from the **built** web app with browser automation. The owner supplies the Windows desktop screenshot.

`docs/delivery/OUTREACH.md` holds ready-to-paste submissions (Awesome lists, AlternativeTo, Show HN, Reddit, "alternative to" wording for DevToys and IT-Tools) and the Search Console steps. **No agent posts anything.** Outward-facing repository changes (`gh repo rename`, `gh repo edit` for description, homepage and topics, Discussions, labels and seed `good first issue` issues) are done only after the owner confirms each one. The social preview image is uploaded by the owner in repository settings (there is no API for it).

## Tracks and milestones

Each milestone ships as its own `Milestone N: ...` commit to `master`. **Milestone 925 is Track A item A1 (this documentation change).** The remaining items are numbered at commit time, starting at 926 and continuing from the highest milestone number at that time (`git log --oneline | grep -i milestone`); this document does not pre-assign them. Gates (`npm run generate:registry`, `npm run check:generated`, `npm test`, `npm run lint`) run roughly every four commits. Small implementation chunks go to fresh weaker-model subagents; the rename codemod and the prerender spike stay with the main session. Track B comes first so that all later work uses the final names.

### Track A: Decision milestone (documentation only)

- **A1 (Milestone 925).** The decision records PD-205 to PD-216 in this document; the Phase 32-DX section in the roadmap; the amended "not a marketing site" statement in the PRD and the amended SEO line in the product spec; the AGENTS.md pointers; the deferred Store and signing entry; and the corrected MSIX/appx statements in the README, PRD, product spec and release document.

### Track B: Rename everything

Footprint measured at planning: about 3,573 files reference `@dude/`, 79 reference the repository URL, 16 reference `github.io` and 28 reference `dude-app`.

- **B1.** `scripts/rename-product.mjs` with an explicit replacement map (scope, URLs, display names, the `appId`, `productName` and `artifactName` in `electron-builder.yml`, the `dude-app://` scheme, the userData folder, storage namespace prefixes, the Hub service and WinSW names, the Android `applicationId` and Expo module names) and a dry-run report first. `scripts/check-stale-names.mjs`, added to `npm run lint`.
- **B2.** Apply: `package.json` workspaces, `tsconfig` paths and imports; regenerate the registry and the lockfile; rebuild Electron (`check:desktop`), the Hub (single-executable build) and the mobile bindings.
- **B3.** Documentation, README links, badges, the `AGENTS.md` files, `ADDING_A_TOOL.md`, workflow names and the `electron-updater` feed (`publish.repo`).
- **B4.** Outward-facing, owner confirms first: `gh repo rename`, the local remote and the memory notes.

### Track C: Domain and hosting

- **C1.** `apps/web/public/CNAME`; production `baseHref` `/`; remove the spa-github-pages trick (`404.html` as an application-shell copy, redirect script removed from `index.html`); `scripts/generate-web-manifest.mjs` (`id`, `scope`, `start_url` `/app`); `ngsw-config.json`; the Open Graph URLs in `index.html`; and the end-to-end specs `e2e/route-fidelity.spec.ts` and `production-direct-route*.spec.ts`.
- **C2.** A runbook for the owner's manual steps: DNS records at the registrar (apex A and AAAA records to GitHub Pages, a `www` CNAME), the custom domain and Enforce HTTPS in repository settings, Search Console and Bing Webmaster verification.

### Track D: Prerender pipeline (spike first)

- **D1.** The SSR spike with its go/no-go gate (PD-207): `@angular/ssr`, `main.server.ts` and `app.config.server.ts` under a web-production-only configuration; the landing page and three tool routes. Fallback: the static generator.
- **D2.** `SeoService` and a custom `TitleStrategy` in `apps/web/src/app/core/`; per-route title, description, canonical, Open Graph, Twitter and JSON-LD, delivered through `buildToolRoutes()`.
- **D3.** The optional `seo` field on `ToolMetadata` (`packages/domain/src/shared/models/tool-metadata.model.ts`) and `scripts/generate-seo.mjs`, added to the `generate:registry` chain and to `check-generator-freshness.mjs`.
- **D4.** Prerender the landing page, `/tools`, the eight category pages, `/desktop` and every in-scope `/tools/<id>` route with related-tool links; the output is a static `index.html` per route.
- **D5.** Hand-written `seo` copy for about 40 high-intent tools, delegated in batches of about eight to fresh weaker-model subagents and then reviewed.
- **D6.** Offline and budget hardening: the service worker still precaches only the application shell, `scripts/check-cache-budget.mjs` holds, a build-time check, a hydration smoke test, and the `postbuild` offline map unaffected.

### Track E: Landing and routing

- **E1.** The route restructure in `core/routing/app.routes.ts` (the shell exception of PD-210) and the `landingRedirectGuard`, with the internal links, the command palette, the deep-link guard, the Hub `index.hub.html` path and the end-to-end route specs.
- **E2.** The landing page: the hero ("Your everyday developer toolbox. Hundreds of tools. One workspace. Your data stays yours."), a search box that opens the command palette, the four value props (privacy-first, offline, composable pipelines, desktop and web), real screenshots, a dated and fact-checked comparison section, the calls to action "Open DUDE-DevTools" (`/app`) and "Download for Windows" (the GitHub release), and a tool and category grid generated from the registry. Colors from theme tokens only.
- **E3.** The `/desktop` page (PD-208).

### Track F: Repository storefront

- **F1.** The README rewrite and docs split (PD-213), including retargeting `scripts/generate-readme-tools.mjs`.
- **F2.** `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `.github/ISSUE_TEMPLATE/` and the pull request template.
- **F3.** Release notes and `CHANGELOG.md` (PD-214); the `publish` job passes `--notes-file`.
- **F4.** Packaging: the Scoop bucket and the WinGet manifest set.
- **F5.** Assets (PD-216): the social preview and `og-image.png` generator, themed screenshots and the demo GIF.
- **F6.** `docs/delivery/OUTREACH.md`.
- **F7.** Outward-facing, owner confirms each: `gh repo edit` for description, homepage (`https://dudetools.top`) and the 20 topics, Discussions, labels and seed `good first issue` issues.

### Track G: Wrap-up

- **G1.** `docs/delivery/PHASE32DX_ACCEPTANCE.md` (the automated evidence, the live passes owed and the owner's manual steps), the roadmap and delivery-history update, the as-built summary in this document, and the memory note.

## As built (Milestones 925–941)

Milestones 925–941 landed between 2026-12-09 and 2026-12-10. The decisions above are unchanged; this section records what shipped and where it differs from the plan. The evidence, the gate record and the owner's steps are in [Phase 32-DX acceptance](PHASE32DX_ACCEPTANCE.md).

**Milestone map.** 925 A1 decisions; 926 B1 codemod and stale-name guard; 927 B2 apply the rename; 928 B3 living documents; 929 D1 prerender spike (go); 930 C1 `dudetools.top`, `baseHref` `/`, the 404 trick removed; 931 C2 domain runbook; 932 F2 contributor files; 933 F6 outreach checklist; 934 F3 release notes and `CHANGELOG.md`; 935 F4 Scoop and WinGet; 936 E1 landing route, Deck to `/app`; 937 F5a social preview and `og-image.png` generator; 938 D3 + D5 SEO data, copy, sitemap and `robots.txt`; 939 D2 + D4 + E2 + E3 head and title strategy, every public page prerendered, the landing and `/desktop` pages; 940 F1 + F5b README, docs split, screenshots and demo GIF; 941 D6 `scripts/check-prerender.mjs` in `postbuild` and `e2e/prerender-smoke.spec.ts`.

**What shipped, by track.**

- **A and B.** The decisions, then the rename ([as built above](#as-built-milestones-926928)).
- **C.** `apps/web/public/CNAME` for `dudetools.top`, production `baseHref` `/`, `404.html` removed from `public/` and written by the build as a copy of the client-rendered shell, the redirect script gone from `index.html`, and the end-to-end specs updated. The [domain runbook](DOMAIN_RUNBOOK.md) lists the owner's DNS, Pages, HTTPS and search-console steps.
- **D.** A static Angular prerender behind a `pages` build configuration (`ng build --configuration production,pages`), 288 routes: 277 tool pages, the landing page, `/tools`, 8 category pages and `/desktop`. The sitemap lists the same 288 URLs. `SeoHeadService` and the title strategy write the title, description, canonical, Open Graph, Twitter and JSON-LD tags. `scripts/generate-seo.mjs` is in the `generate:registry` chain and the freshness check. 42 tools have hand-written copy; the rest derive theirs. `scripts/check-prerender.mjs` (a `postbuild` step) fails the build on a missing, duplicated or inconsistent page, and `e2e/prerender-smoke.spec.ts` checks the prerendered HTML without JavaScript and that the browser app replaces it.
- **E.** `landingRedirectGuard` sends `/` to `/app` on Electron, the Hub web build, Android and a standalone installed PWA; the PWA `start_url` is `/app`; the one-time shell exception is noted in `apps/web/src/app/shell/AGENTS.md` and `core/AGENTS.md`. The landing page and the `/desktop` page use theme tokens only.
- **F.** A landing-page README with `docs/TOOLS.md`, `docs/DESKTOP.md` and `docs/DEVELOPMENT.md` (the tool table now generates into `docs/`); `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, issue forms and a pull request template; generated release notes and `CHANGELOG.md`; the Scoop and WinGet manifests (unsigned) and a `winget-releaser` workflow that does nothing without its token (replaced in Milestone 953 by CI-generated manifests attached to each release and a `wingetcreate` submission, see PD-214); `scripts/generate-social-preview.mjs`; `scripts/capture-screenshots.mjs`, fresh screenshots and a demo GIF; [OUTREACH.md](OUTREACH.md).

**Deviations from the plan.**

- **Copy lives in sibling `<id>.seo.ts` files, not in a `seo` manifest field.** PD-209 and D3 put the copy in `ToolMetadata.seo`. Manifests are imported by the browser bundle, so about 40 hand-written paragraphs there would have grown it for nothing. The copy sits in `packages/tool-registry/src/tools/<id>/<id>.seo.ts` and is read by `scripts/generate-seo.mjs`; `packages/domain` carries only the `ToolSeoCopy` model type, not a `ToolMetadata` field. Adding a tool still needs no shell or core edit, and `ADDING_A_TOOL.md` documents the file as optional.
- **A `seo-scope.generated.ts` split.** The in-scope filter and the allow-list are generated into a small file separate from `seo-pages.generated.ts`, so the browser can ask whether a tool has a public page without importing all the copy.
- **277, not 273, web-capable tools.** The generator's rule (no `web: 'unavailable'` capability, plus the allow-list `regex`, `git-diff`, `hash-manifest`, `html-preview` and `markdown-workspace`) gives 277 of 334; the planning figure of 273 counted only the tools without a `web: 'unavailable'` capability (273 today, which includes html-preview: its manifest declares no web-unavailable capability, so its allow-list entry is redundant), before the four other allow-listed tools were added on top; the filter follows the registry. 57 tools are desktop-only.
- **No hydration.** PD-207 expected the tool to load after hydration. The browser app replaces the prerendered DOM instead; the head tags survive because the title strategy leaves a prerendered head untouched. A crawler that runs JavaScript sees the real tool UI on `/tools/<id>/`.
- **The category, landing and `/desktop` pages are real components that render in the browser too**, not server-only shells; `/tools/` in the browser is the application's own Browse Tools.
- **Screenshots come from a capture script** (`scripts/capture-screenshots.mjs`) driving the built app, and the demo GIF from the Claude in Chrome recorder (1568 by 744, about 2.7 MB).
- **D6 closed after the other tracks** (Milestone 941) because the check needs the final page set.

**Known limitations.** No hydration, as above. Derived pages (235 of 277) may be thin and can be marked `noindex` if Search Console reports it. The `.top` TLD carries reputation risk. The demo GIF could be re-recorded smaller. The comparison is dated 2026-12-09 and must be rechecked.

**Done on 2026-12-10.** B4 (`gh repo rename DUDE-DevTools`, with the local `origin` remote updated) and F7 (description, homepage `https://dudetools.top`, the 20 existing topics kept, Discussions on, labels created, seed `good first issue` issues #29 to #33) were approved by the owner and run. The Phase 32-DX commits were then pushed, so the seed issues' files are on GitHub and the site is live at `dudetools.top`. The owner's DNS, Pages, Search Console, social-preview, WinGet-token and publishing steps were done on 2026-12-10, and the live passes closed the same day except the WinGet catalog install (waiting for the catalog to accept the first submission) and the outreach posts, which stay the owner's ([acceptance](PHASE32DX_ACCEPTANCE.md#live-acceptance)). Neither gates 32-SS4.

**Milestone 960: layout shift on the public pages.** PageSpeed measured CLS 0.82 (mobile) and 0.323 (desktop) on the live landing page; nothing else failed. Angular inlines critical CSS with Beasties and defers the full stylesheet (`media="print"`). Before matching a selector against the page, Beasties strips its pseudo-classes with a greedy pattern, which turns `:root:not([data-theme=light]):not([data-contrast=high])` into an empty selector, so every theme-token block was dropped: the first paint had no colors, spacing or density tokens, and the page moved when the stylesheet arrived. The `pages` build configuration now sets `optimization.styles.inlineCritical: false` (the stylesheet blocks first paint, which also gives a saved light or high-contrast theme its colors from the first frame). `scripts/check-prerender.mjs` fails any prerendered page with a deferred stylesheet. Electron and the Hub web build are unchanged: their shell paints nothing before Angular boots.

## Critical files

- `apps/web/src/app/core/routing/app.routes.ts`, `core/registry/tool-routes.ts`, `app.config.ts`
- `apps/web/src/index.html`, `apps/web/public/{404.html,CNAME,manifest.webmanifest}`, `angular.json`, `ngsw-config.json`
- `packages/domain/src/shared/models/tool-metadata.model.ts`, `packages/tool-registry/src/tools/*/*.manifest.ts`
- `scripts/{tool-manifests,generate-web-manifest,generate-readme-tools,check-generator-freshness,check-cache-budget}.mjs`, and the new `generate-seo.mjs`, `rename-product.mjs`, `check-stale-names.mjs` and `generate-social-preview.mjs`
- `.github/workflows/ci.yml` (the web deploy and the `publish` job) and `electron-builder.yml`
- `README.md`, `docs/DUDE_PRD.md`, `docs/product/PRODUCT_SPEC.md`, `docs/delivery/ROADMAP.md`

## Verification

The exit gate is the automated evidence below plus the owner's external checks, recorded in `PHASE32DX_ACCEPTANCE.md` at the end of the phase. None of the owner's external checks gates 32-SS4.

- **Gates:** `npm run generate:registry && npm run check:generated`, `npm test`, `npm run lint` (which includes the design-token lint, the theme-contrast matrix and the stale-name guard once it exists), `ng build`, `check:desktop`, the Hub build and the Android CI job.
- **Prerender:** fetch the built `dist/**/tools/json/index.html` and confirm a unique title, description, canonical URL, Open Graph tags, valid JSON-LD and visible body text without JavaScript. The sitemap's URL count equals the in-scope tool count plus the landing, browse, category and `/desktop` pages. `robots.txt` references the sitemap.
- **Production direct routes:** serve the production build and hard-navigate `/`, `/app`, `/tools/<id>`, a non-prerendered route and an offline reload. No 404 trick remains, tools load after hydration, the offline PWA works and the cache budget holds.
- **Hosts:** Electron, the Hub web build and Android land on `/app`, never on the landing page. The installed PWA opens `/app`.
- **Accessibility and theme:** the landing page in every theme and contrast mode.
- **Rename:** the stale-name guard passes, and the desktop, Hub and Android builds run under the new names.
- **External (owner-run):** Google Rich Results Test and PageSpeed on a few tool pages, the Search Console sitemap submission, and the social-preview unfurl on Discord and LinkedIn.

## Manual steps only the owner can do

DNS records at the registrar; the GitHub Pages custom domain and HTTPS; Search Console and Bing Webmaster verification; the social-preview upload; the Windows desktop screenshot; the personal access token secret for WinGet automation; publishing draft releases; all outreach posting; and the repository rename and repository-settings changes (B4, F7), which were approved and done on 2026-12-10.

## Risks

- **Server rendering against browser-only tools.** Mitigated by the SEO-shell design and by the D1 go/no-go with a static-generator fallback.
- **Rename blast radius.** Scripted with a dry-run report first, guarded by the stale-name lint, and executed only after 32-SS3 closed.
- **The `.top` domain.** Some spam filters and social platforms treat the TLD with suspicion. The social unfurl and indexing results are watched.
- **Thin content.** Only about 40 tools get hand-written copy. Derived pages are templated and labeled, and may be marked `noindex` if Search Console reports thin-content issues.
- **Comparison accuracy.** Every competitor claim is verified and dated at write time, and removed rather than left to go stale.
- **Origin reset.** Moving to a new origin drops existing web storage; accepted by PD-206.
- **The old `github.io` page** cannot be unpublished while a custom domain is set. It only redirects, which is the desired end state.
