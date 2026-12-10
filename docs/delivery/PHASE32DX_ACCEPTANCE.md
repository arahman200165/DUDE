# Phase 32-DX implementation and acceptance evidence

**Status: implementation complete (Milestones 925-941); the outward-facing steps (B4, F7) were done on 2026-12-10 with the owner's approval; the owner's manual steps and the live passes are owed.** Discoverability and Public Presence is built: the rename to DUDE-DevTools, the `dudetools.top` domain configuration, a prerendered public site (landing, `/tools`, eight category pages, `/desktop` and 277 tool pages), the Deck at `/app`, a landing-page README with a docs split, contribution files, generated release notes, unsigned Scoop and WinGet packaging, the social images, screenshots and demo GIF, and the outreach checklist. The repository rename (B4) and the repository settings (F7) are **done**. Everything else that touches the outside world is **owed**: DNS, Search Console, publishing, outreach, and every live browser, host and unfurl check. None of the owed steps has been run, and none is claimed. **None of them gates Phase 32-SS4.**

The decisions are [PD-205 to PD-216](PHASE32DX_PLAN.md); the as-built record is [As built (Milestones 925-941)](PHASE32DX_PLAN.md#as-built-milestones-925941). The owner's DNS and repository steps are in the [domain runbook](DOMAIN_RUNBOOK.md) and the posting checklist is [OUTREACH.md](OUTREACH.md). The public pages are discoverability only: no advertising, analytics, tracking, account wall or content-marketing pages ([PD-212](PHASE32DX_PLAN.md)).

## Implemented scope

| Milestone | Item | Implementation |
|---|---|---|
| 925 | A1 | Decisions PD-205 to PD-216; the roadmap entry; the amended product boundary; the MSIX/appx statements corrected (documentation only) |
| 926 | B1 | `scripts/rename-product.mjs` codemod (dry-run only) and the `scripts/check-stale-names.mjs` guard in `npm run lint` |
| 927 | B2 | The codemod applied across code, config and active documents; the lockfile and registry regenerated |
| 928 | B3 | Living-documentation identifiers and the as-built rename record in the plan |
| 929 | D1 | The prerender spike: a go. Static Angular prerender behind a `pages` build configuration (`app.config.server.ts`, `main.server.ts`, `seo.routes.ts`) |
| 930 | C1 | `CNAME` for `dudetools.top`, production `baseHref` `/`, the `404.html` redirect trick removed, the end-to-end specs updated |
| 931 | C2 | [Domain runbook](DOMAIN_RUNBOOK.md): DNS at the registrar, the Pages custom domain, HTTPS, Search Console and Bing verification |
| 932 | F2 | `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, the bug and tool-request issue forms, `config.yml` and the pull request template |
| 933 | F6 | [OUTREACH.md](OUTREACH.md): ready-to-paste submissions, "alternative to" wording and a post-launch watch list |
| 934 | F3 | Generated draft-release bodies (`scripts/generate-release-notes.mjs`), `CHANGELOG.md` (`scripts/generate-changelog.mjs`), the `publish` job passes `--notes-file` |
| 935 | F4 | Scoop manifest, WinGet manifest set (unsigned), `scripts/update-packaging-manifests.mjs` and the `winget-releaser` workflow |
| 936 | E1 | The landing route in every host: the Deck moves to `/app`, `landingRedirectGuard`, PWA `start_url` `/app`, the documented shell exception |
| 937 | F5a | `scripts/generate-social-preview.mjs`: the 1280 by 640 social preview and the 1200 by 630 `og-image.png`, tool counts read from the registry |
| 938 | D3 + D5 | Per-tool SEO data and 42 hand-written copies in sibling `<id>.seo.ts` files, `scripts/generate-seo.mjs`, `sitemap.xml` and `robots.txt` |
| 939 | D2 + D4 + E2 + E3 | `SeoHeadService` and the title strategy, every public page prerendered (288 routes), the landing page and the `/desktop` page |
| 940 | F1 + F5b | The landing-page README, `docs/TOOLS.md`, `docs/DESKTOP.md`, `docs/DEVELOPMENT.md`, fresh screenshots (`scripts/capture-screenshots.mjs`) and the demo GIF |
| 941 | D6 | `scripts/check-prerender.mjs` as a `postbuild` step of the pages build, and `e2e/prerender-smoke.spec.ts` |
| Done 2026-12-10 | B4, F7 | The repository rename and the repository settings (description, homepage, topics, Discussions, labels, seed issues #29 to #33); see [Outward-facing steps](#outward-facing-steps) |
| 953 | F4 follow-up | Manifests become templates; the `publish` job generates and attaches them to every release (`scripts/generate-packaging-manifests.mjs`), Scoop installs from the latest release, and `winget.yml` submits with `wingetcreate` (new package and new versions) |

## Automated evidence

The exit gate is [the plan's Verification section](PHASE32DX_PLAN.md#verification). The numbers below were measured on the production build (`ng build --configuration production,pages`) at Milestone 941.

### What was measured

| Requirement | Evidence | What it shows |
|---|---|---|
| Every public page is prerendered | `ng build --configuration production,pages` writes 288 static routes: 277 web-capable tool pages, `/`, `/tools`, 8 category pages and `/desktop` | The sitemap URL count is 288 and equals the in-scope pages (277 + 1 + 1 + 8 + 1) |
| Head tags are correct on every page | `scripts/check-prerender.mjs` over all 288 sitemap URLs (the `postbuild` step), unit-tested by `scripts/check-prerender.spec.mjs` | Each page exists as `<path>/index.html`, has a unique title, a meta description, exactly one canonical (`https://dudetools.top/...` with a trailing slash) equal to its sitemap URL, `og:url` equal to the canonical, exactly one parseable JSON-LD script, no `noindex`, an `<h1>` and visible text inside `<app-root>`. Site-wide: the tool pages on disk and in the sitemap match, `404.html` carries no redirect script and the service worker precaches no prerendered page |
| The offline cache budget holds | `scripts/check-cache-budget.mjs` | The prefetched app group is 528.2 kB of 800 kB; prerendered HTML is not precached |
| The initial bundle | The production build output | 1.37 MB raw, 351 kB transfer |
| Scope follows the registry | `scripts/generate-seo.mjs` (in `generate:registry`, covered by `check:generated`) | 277 of 334 tools are web-capable (including the allow-list: `regex`, `markdown-workspace`, `git-diff`, `hash-manifest`, `html-preview`); 57 are desktop-only and get no page of their own |
| Hand-written copy | `apps/web/src/app/core/seo/seo-pages.generated.spec.ts` | 42 tools have hand-written copy in `<id>.seo.ts`; the rest derive theirs and are labeled as derived in the generator report |
| Targeted unit specs | `seo`, `routing` and `registry` specs under `apps/web/src/app/core/` | 87 passing |
| The browser replaces the prerendered DOM | `e2e/prerender-smoke.spec.ts` | With JavaScript off, `/tools/json/` and `/` show their H1 and the How to use section; with JavaScript on, the app boots into the real page at the same URL with the head intact and an H1 created by Angular, not the parser |
| Landing redirect in every host | `landing-redirect.guard.spec.ts` | `/` redirects to `/app` on Electron, the Hub web build, Android and a standalone installed PWA; it shows the landing page in a normal browser |
| No 404 trick | `check-prerender.mjs`, `e2e/production-direct-route*.spec.ts` | `404.html` is a copy of the client-rendered shell and has no spa-github-pages script |
| Rename | `scripts/check-stale-names.mjs` (in `npm run lint`) | No stale old-name identifier in a tracked text file or path outside the historical records |

### Exit gate status

| Requirement | Automated evidence | Owed live pass |
|---|---|---|
| The `json` page and the landing page have their own title, description, canonical, Open Graph tags, valid JSON-LD and visible text without JavaScript | `check-prerender.mjs` over all 288 pages; `e2e/prerender-smoke.spec.ts` | P2 (Rich Results Test), P3 (PageSpeed) |
| The sitemap count equals the in-scope pages | 288 = 288 | O3 (Search Console accepts the sitemap) |
| The production build's direct routes work with no 404 redirect | `production-direct-route*.spec.ts`, `check-prerender.mjs` | P1 (the deployed domain) |
| Electron, the Hub and Android land on `/app`; the installed PWA opens `/app` | `landing-redirect.guard.spec.ts`, the manifest spec (`start_url` `/app`) | P4 (live hosts) |
| The offline cache budget holds | `check-cache-budget.mjs`: 528.2 kB of 800 kB | None |
| The landing page passes the contrast matrix in every theme | `check-theme-contrast.mjs` (tokens only) | P5 (the landing page in every theme and contrast mode) |
| The stale-name guard passes | `check-stale-names.mjs` | None |

## Gate record

Whole-repository gate results, filled in by the main session after the last Milestone 941 commit. Results recorded 2026-12-10 against the Milestone 941 tree.

| Gate | Command | Result |
|---|---|---|
| Registry and generated files | `npm run generate:registry && npm run check:generated` | Pass 2026-12-10: 23 generator outputs fresh and repeatable |
| Unit tests | `npm test` | Pass 2026-12-10: packages 780 files / 5,666 tests; app 946 files / 10,218 tests (after fixing two specs that assumed the spike-era H1 and `routes[1]` as the shell) |
| Lint (design tokens, contrast matrix, stale names) | `npm run lint` | Pass 2026-12-10: eslint, boundaries, design tokens (0 violations), theme contrast (144 combinations, 49,008 checks), inventory, stale names (7,882 files) |
| Production build (pages) with `postbuild` checks | `npm run build` | Pass 2026-12-10: 288 prerendered routes; initial 1.37 MB / 351 kB transfer; prefetched app 528.2 kB of 800 kB; `check-prerender`: 288 sitemap pages OK. Playwright default suite 150/150 (incl. `prerender-smoke`, `landing`, `route-fidelity`) |
| Desktop | `npm run check:desktop` | Pass 2026-12-10 (after `ng build --configuration production,electron`) |
| Hub build | `npm run hub:compile` and `npm run build:hub-web` | Pass 2026-12-10: `dist/hub/dude-devtools-hub.cjs` built; Hub web prefetched app 543.2 kB of 800 kB, Hub-offline verified |
| Android CI | the `mobile-package` job | Not run locally (CI only); owed on the next push |

## Known limitations

1. **No hydration.** The browser app replaces the prerendered DOM; it does not reuse it. A crawler that runs JavaScript therefore sees the real tool UI on `/tools/<id>/`; the head tags survive because `AppTitleStrategy` leaves a prerendered head untouched. The landing page, `/desktop` and the category pages render the same component in both, so they look the same either way. `/tools/` in the browser is the application's own Browse Tools, not the prerendered browse page.
2. **Derived pages may be thin.** Only 42 tools have hand-written copy; the other 235 web-capable pages are templated from the title, description and keywords. If Search Console reports thin content, mark the derived pages `noindex` (a later, evidence-based decision; [PD-209](PHASE32DX_PLAN.md)).
3. **`.top` reputation.** Some spam filters and social platforms treat the TLD with suspicion. Watch indexing and the social unfurl; the fallback is a different domain by a dated decision.
4. **The demo GIF is large.** It was captured with the Claude in Chrome recorder (1568 by 744, about 2.7 MB) and could be re-recorded smaller.
5. **The comparison is dated.** The README and landing-page comparison with other tools reflects those projects' own documentation on 2026-12-09 and must be rechecked before it is relied on or promoted.
6. **No Windows desktop screenshot.** The owner supplies it ([PD-216](PHASE32DX_PLAN.md)); the docs use the web screenshots until then.
7. **The installer stays unsigned.** SmartScreen warns on first run; Store listing and code signing are deferred entirely ([PD-215](PHASE32DX_PLAN.md)).
8. **Origin reset.** The move to `dudetools.top` starts with empty web storage; accepted by [PD-206](PHASE32DX_PLAN.md).

## Owed live passes

None gates 32-SS4. Record counts and words only; a failure is a defect to fix and rerun.

- [ ] **P1. Deployed domain.** Hard-navigate `https://dudetools.top/`, `/app`, `/tools/json/`, a tool page that is not prerendered and an unknown URL, then reload each offline. Expect no 404 redirect, the real tool after load and the offline PWA working.
- [ ] **P2. Rich Results Test.** Run Google's Rich Results Test on the landing page and two or three tool pages. Expect the `WebSite`, `Organization`, `WebApplication` and `BreadcrumbList` items valid and no errors.
- [ ] **P3. PageSpeed.** Run PageSpeed Insights on the landing page and a tool page (mobile and desktop). Record the scores and anything that fails.
- [ ] **P4. Live hosts.** Electron (packaged), the Hub web build and the Android app each open on `/app` and never on the landing page; an installed PWA opens `/app`.
- [ ] **P5. Landing page in every theme and contrast mode.** Open the landing page and `/desktop` in each theme, each contrast mode and forced colors. `check-theme-contrast.mjs` covers tokens only; look for unreadable text and broken focus rings.
- [ ] **P6. Social unfurl.** Paste the landing page and a tool page into Discord and LinkedIn after the social preview is uploaded. Expect the `og-image.png` card with the right title.
- [ ] **P7. Scoop and WinGet.** Install with the Scoop command (the latest release's attached manifest) and, after the first WinGet pull request is merged, from WinGet. Expect a silent install and the SmartScreen steps on the `/desktop` page to match what you see.

## Owner manual steps

Only the owner can do these. Tick each when done and record the date.

- [ ] DNS at the registrar: apex A and AAAA records to GitHub Pages and a `www` CNAME ([domain runbook](DOMAIN_RUNBOOK.md)).
- [ ] GitHub Pages: set the custom domain `dudetools.top` and turn on Enforce HTTPS.
- [x] Google Search Console: domain property verified by DNS TXT, `https://dudetools.top/sitemap.xml` submitted and indexing of `/` requested (2026-12-10). Bing Webmaster Tools is optional and skipped: Bing reads the sitemap from `robots.txt`.
- [ ] Upload `docs/assets/social-preview.png` as the repository social preview (Settings; there is no API for it).
- [ ] Take the Windows desktop screenshot and add it to the README and `/desktop` page.
- [ ] Create the `WINGET_TOKEN` personal access token secret, publish the first release built after Milestone 953 (the publish submits it to WinGet), and sign the Microsoft CLA on that first winget-pkgs pull request ([packaging/README.md](../../packaging/README.md)).
- [ ] Publish the draft releases when ready (the `publish` job leaves every release a draft).
- [ ] Post the outreach submissions ([OUTREACH.md](OUTREACH.md)); no agent posts anything ([PD-216](PHASE32DX_PLAN.md)).
- [ ] Run the live passes P1 to P7 above.
- [ ] Recheck the dated comparison before promoting the project.
- [x] Approve or decline B4 and F7 below (approved; done 2026-12-10).

## Outward-facing steps

These changed the public GitHub repository, so an agent ran each only after the owner approved it.

| Step | Action | Status |
|---|---|---|
| B4 | `gh repo rename DUDE-DevTools`, then update the local `origin` remote and the memory notes | Done 2026-12-10: `origin` is `https://github.com/arahman200165/DUDE-DevTools.git`; GitHub redirects the old URL |
| F7 | `gh repo edit` for the description, the homepage (`https://dudetools.top`) and the 20 topics; turn on Discussions; create the labels; seed `good first issue` issues | Done 2026-12-10: description and homepage set; the 20 existing topics kept unchanged; Discussions on; labels `tool-request`, `area: web`, `area: desktop`, `area: hub` and `seo-copy` created; seed issues #29 (CSV tools page copy), #30 (JSON utilities page copy), #31 (IP address tools page copy), #32 (remove the redundant `html-preview` SEO allow-list entry) and #33 (make the README demo GIF smaller) opened |

The repository URL used in the documents (`github.com/arahman200165/DUDE-DevTools`) resolves now. The seed issues reference files that reach GitHub with the next push: the Phase 32-DX commits (Milestones 925 to 941) are local and **not yet pushed**. The social-preview image upload is still an owner step (there is no API for it).
