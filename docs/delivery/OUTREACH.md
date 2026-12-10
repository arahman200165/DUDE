# Outreach checklist: telling people DUDE-DevTools exists

Status: **owner-run. Nothing in this document is automated, and no agent or CI job posts anything.** This is the Track F6 deliverable of [Phase 32-DX](PHASE32DX_PLAN.md). The decision it implements is PD-216 (outreach is a checklist document only; the owner posts). Related: [Domain runbook](DOMAIN_RUNBOOK.md) · [Contributing](../../CONTRIBUTING.md).

Facts used in every text below (state them exactly, do not round up):

- Name: DUDE-DevTools. Tagline: "Your everyday developer toolbox. Hundreds of tools. One workspace. Your data stays yours."
- 334 tools, of which 277 run in the browser. Composable pipelines that chain tools.
- Offline-capable PWA at https://dudetools.top. Windows desktop app (an unsigned NSIS installer on GitHub Releases, a Scoop manifest, WinGet pending). Optional self-hosted Hub and an Android preview.
- MIT licensed. No account, no tracking. Tools run client-side.
- Repository: https://github.com/arahman200165/DUDE-DevTools

## Contents

- [1. Purpose and rules](#1-purpose-and-rules)
- [2. Pre-flight checklist](#2-pre-flight-checklist)
- [3. Wording for comparisons](#3-wording-for-comparisons)
- [4. Submissions](#4-submissions)
- [5. Search Console and Bing](#5-search-console-and-bing)
- [6. What to watch afterwards](#6-what-to-watch-afterwards)
- [7. Tracking table](#7-tracking-table)

## 1. Purpose and rules

1. The owner posts, by hand, from their own accounts. Nothing here is scripted, scheduled or posted by an agent.
2. Post only after **both** are true: the site is live on `https://dudetools.top` with HTTPS, and a release is published (not a draft) on GitHub.
3. One channel at a time, a few days apart. Read and answer every reply. Do not ask anyone to upvote, star or share.
4. Read each venue's current rules on the day you post. Rules change, and this document's notes on them are guidance, not a copy of the rules. Where a rule below says "verify", it was not confirmed when this was written (2026-12-09).
5. Never post fabricated ratings, testimonials or usage numbers. Do not claim "no tracking" beyond what the shipped build does ([PD-212](PHASE32DX_PLAN.md#pd-212--product-boundary-amended-public-landing-category-and-tool-pages-are-in-scope)).
6. Record each post in the [tracking table](#7-tracking-table).

## 2. Pre-flight checklist

Do not post until every box is ticked.

- [ ] `https://dudetools.top` loads, HTTPS is enforced, and `www.dudetools.top` redirects to it ([DOMAIN_RUNBOOK.md](DOMAIN_RUNBOOK.md) section 6).
- [ ] A hard load of `/`, `/app` and a `/tools/<id>` page works, and the installed PWA works offline.
- [ ] `sitemap.xml` is submitted in Google Search Console and Bing Webmaster Tools ([section 5](#5-search-console-and-bing)).
- [ ] The repository social preview (1280 by 640) is uploaded in repository **Settings**, then **General**, then **Social preview** (the owner uploads it; there is no API).
- [ ] `og-image.png` (1200 by 630) unfurls on the platforms in [section 6](#6-what-to-watch-afterwards).
- [ ] The README storefront is in place: Try Online and Download buttons on the first screen, screenshots, the comparison section, and a short install section.
- [ ] `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, the issue templates and the pull request template are on `master`.
- [ ] A release is **published** (not a draft) with human-readable notes: the alpha notice, the Windows install and SmartScreen steps, and checksums.
- [ ] The Scoop manifest points at the published release and `scoop install` works from a clean machine. Do not mention WinGet in any post until its manifest is merged upstream.
- [ ] Screenshots and the demo GIF (about 30 seconds) exist in the repository and render in the README.
- [x] The repository description, homepage (`https://dudetools.top`) and topics are set (set 2026-12-10, with the owner's approval; [PD-216](PHASE32DX_PLAN.md#pd-216--assets-and-outreach-automated-generation-owner-supplied-desktop-screenshot-an-outreach-checklist-only)).
- [ ] The tool count in your text matches the site (334 total, 277 in the browser at the time of writing; recheck before each post).

## 3. Wording for comparisons

Comparisons are factual, dated and respectful. DevToys, IT-Tools and DevUtils are mature, well-regarded tools; the message is "different trade-offs", never "better".

1. Allowed phrasing: "an open-source alternative to DevToys and IT-Tools that runs in the browser and on Windows", "a free alternative to DevUtils for Windows and the browser".
2. Only state facts from the table below. If a cell says "not stated", say nothing about it. Do not turn "not stated" into "does not have".
3. Date every comparison: "checked 2026-12-09 against each project's README or website". Recheck before reusing it after about three months, and drop a claim instead of leaving it to go stale.
4. Never disparage, never imply a project is abandoned, slow, insecure or unmaintained, and never use superlatives ("best", "only", "finally").
5. Name what the others do well when it is relevant: DevToys offers macOS and Linux builds, a CLI and an extension SDK; IT-Tools is easy to self-host with Docker; DevUtils is a native macOS app.

Verified facts (checked 2026-12-09 against each project's README or website):

| | DUDE-DevTools | DevToys | IT-Tools | DevUtils |
|---|---|---|---|---|
| Platforms | Windows desktop and any modern browser (PWA) | Windows, macOS, Linux | Any browser (hosted web app) | macOS |
| Web app | Yes | Not stated | Yes (it-tools.tech) | Not stated |
| Desktop app | Windows | Yes (Windows, macOS, Linux) | Not stated | Yes (macOS, native) |
| Self-hostable | Yes (optional Hub and the static web build) | Not applicable (desktop app) | Yes (Docker, Cloudron, Tipi, Unraid) | Not stated |
| Offline | Yes (installed PWA and desktop app) | Yes (default tools described as offline) | Not stated | Yes ("works entirely offline") |
| License | Open source, MIT | Open source, MIT | Open source, GPL-3.0 | Not stated |
| Price | Free | Free | Not stated | Paid, one-time perpetual license from $29 (1 year of updates included) |
| Tool count | 334 (277 in the browser) | 30 default, more via extensions | Not stated | 47+ |
| Chaining tools / pipelines | Yes (composable pipelines) | Not stated | Not stated | Not stated |
| Plugins | No plugin marketplace (tools are added in-repo) | Yes (extensions, SDK) | Not stated (tools are added in-repo) | Not stated (Alfred, Raycast and Terminal integrations) |

Sources: https://devtoys.app, https://devtoys.app/download, https://github.com/DevToys-app/DevToys, https://github.com/CorentinTh/it-tools, https://it-tools.tech, https://devutils.com, https://devutils.com/pricing.

Note: DevToys and DevUtils both have "Smart Detection", which suggests a tool for clipboard data. That is not chaining; do not compare it to pipelines.

## 4. Submissions

Each entry has a target, the rules to check, and text to paste. Edit the text to fit the venue's format; never paste a longer text than the venue allows.

### Shared short texts

**One line (about 100 characters):**

> DUDE-DevTools: 334 developer tools in one offline-capable workspace, in the browser and on Windows. MIT, no account.

**Short description (about 300 characters):**

> DUDE-DevTools is an open-source developer toolbox: 334 tools (277 run in the browser) for data, text, encoding, security, dates, web and documents, with composable pipelines that chain tools together. Offline-capable PWA at dudetools.top and a Windows desktop app. No account, no tracking; tools run client-side.

### 4.1 Awesome lists

Rules for every list: submit one pull request per list, follow its entry format exactly, check that the list is still active (recent commits, open pull requests being merged), and read its scope first. Many lists have minimum-age or minimum-star rules. Do not open a pull request against a list where the project does not fit; an honest "does not fit" is the right outcome. Do not invent repository URLs: the lists below were opened and confirmed to exist on 2026-12-09, and everything else is a search term to verify yourself.

| Candidate | Fit | Verified URL and notes |
|---|---|---|
| awesome-electron | Good if the thresholds are met: the Windows app is Electron | https://github.com/sindresorhus/awesome-electron ([contributing.md](https://github.com/sindresorhus/awesome-electron/blob/main/contributing.md)). Its stated rules at the time of checking: at least 100 stars and 30 days since creation, an English README, a screenshot, a binary for at least one OS, one pull request per suggestion, entry format `[title](link) - Description.` Check the star count first; do not submit below the threshold. |
| awesome-pwa | Good: an offline-capable PWA | https://github.com/hemanth/awesome-pwa. Lists PWAs by category. Read its guidelines (linked from its README) before the pull request. |
| awesome-angular | Reasonable: Angular 22, standalone components and signals; check whether an app (not a library or learning resource) belongs in a section | https://github.com/PatrickJS/awesome-angular. Its README welcomes pull requests; read its `contributing.md` and look for an "apps" or "showcase" section. If there is none, skip it. |
| awesome-privacy | Possible: the pitch is local-first and no tracking, but verify it accepts developer tools and that you can meet its inclusion criteria (open source, licence, evidence for privacy claims) | https://github.com/Lissy93/awesome-privacy. The README links a "Submit an Addition" guide; read it first. |
| awesome-selfhosted | **Weak fit; probably skip.** The main product is a PWA and a desktop app, not self-hosted server software. Only the optional Hub is self-hosted, and it is a sync and personal-knowledge service, not a developer-tools server. Consider it only if the Hub has a stable release and its own documentation, and only for the Hub. | https://github.com/awesome-selfhosted/awesome-selfhosted. Its inclusion rules were not visible on the repository page; find the current contribution guide (it may live in a separate data repository) before deciding. |
| Developer-tools lists | Search for: "awesome developer tools", "awesome dev tools", "awesome web tools", "awesome local-first". Verify scope, last commit date and pull request activity | No URL is given here on purpose: pick the active ones yourself. |

Entry text (adapt to the list's format):

- awesome-electron: `[DUDE-DevTools](https://github.com/arahman200165/DUDE-DevTools) - Developer toolbox with 334 tools and composable pipelines, offline-first.`
- awesome-pwa: `[DUDE-DevTools](https://dudetools.top) - Offline-capable developer toolbox with hundreds of client-side tools and composable pipelines.`
- awesome-angular: `[DUDE-DevTools](https://github.com/arahman200165/DUDE-DevTools) - Open-source developer toolbox built with Angular standalone components and signals, as an offline PWA and a Windows app.`
- awesome-privacy: `[DUDE-DevTools](https://dudetools.top) - Developer tools that run client-side in the browser or on Windows. No account, no tracking, MIT licensed.`

Pull request description (all lists):

> Adds DUDE-DevTools under <section>. It is an MIT-licensed developer toolbox (334 tools, 277 in the browser) available as an offline-capable PWA and a Windows app. Repository: https://github.com/arahman200165/DUDE-DevTools. I read the contribution guidelines and checked that it is not already listed. Happy to adjust the wording or move it.

### 4.2 AlternativeTo

Target: https://alternativeto.net (create or sign in to an account, then use "Add application" or the "Add Alternatives" link on an existing application page). Known pages to attach to: https://alternativeto.net/software/devtoys/ (confirmed to exist 2026-12-09). Find the IT-Tools and DevUtils pages by search and verify their addresses yourself.

Rules to check: the site's submission guidelines and any rules on self-submission; entries are reviewed by moderators and may ask for a stable download or website. Keep it factual, do not rank.

Fields (as AlternativeTo asks; the exact form may differ):

| Field | Text |
|---|---|
| Name | DUDE-DevTools |
| Website | https://dudetools.top |
| Short description (about 80 characters) | Open-source developer toolbox for the browser and Windows. |
| Description | DUDE-DevTools is an open-source developer toolbox with 334 tools (277 run in the browser) covering data, text, encoding, security, dates, web and documents. Tools can be chained into composable pipelines. It runs as an offline-capable PWA at dudetools.top and as a Windows desktop app, with an optional self-hosted Hub and an Android preview. No account is needed, tools run client-side, and nothing is tracked. |
| Platforms | Web (PWA), Windows. Add Self-Hosted and Android only if the form separates them and you are comfortable describing both as optional or preview. |
| License | MIT, free |
| Tags | developer tools, utilities, json, base64, regex, hash, pwa, offline, open source, privacy |
| Alternative to | DevToys, IT-Tools, DevUtils |
| Source code | https://github.com/arahman200165/DUDE-DevTools |

### 4.3 Product Hunt (optional)

Target: https://www.producthunt.com. Optional; the audience is mostly not developers looking for utilities, so treat it as low priority. Rules to check: current launch guidelines, one launch per product, and no request for upvotes (do not use "upvote" in the text or ask for votes elsewhere).

- Name: DUDE-DevTools
- Tagline (60 characters or fewer): `Your everyday developer toolbox, offline and private`
- Description (260 characters or fewer): `334 developer tools in one workspace, with pipelines that chain them. Offline-capable PWA and a Windows app. Open source (MIT), no account, no tracking; tools run client-side.`
- First comment: the "What it is, why, what is different" paragraphs from the Show HN comment below, shortened.
- Assets: the 1200 by 630 image, the demo GIF, and two or three screenshots.

### 4.4 Show HN

Target: https://news.ycombinator.com/submit (read https://news.ycombinator.com/showhn.html and the site guidelines first).

Etiquette:

1. A Show HN must be something people can try. Link to `https://dudetools.top`, not to a landing page that needs sign-up (there is none).
2. Use a plain title, no marketing language, no capitals for emphasis, no emoji. The title, including "Show HN: ", must be 80 characters or fewer.
3. Post the first comment yourself right away. Keep it factual and short.
4. Do not ask anyone to upvote or comment, and do not share a link to the submission to get votes. Voting rings are detected and penalised.
5. Reply to every question, politely, for the first few hours. Accept criticism; say "good point" and file an issue.
6. Do not repost the same project if it does not get traction. Wait a long time and only repost with a substantial change.
7. A weekday morning in US time is the usual choice. Do not post during a release you are still fixing.

Title (76 characters):

> Show HN: DUDE-DevTools - open-source developer toolbox, PWA and Windows app

Alternative (72 characters):

> Show HN: DUDE-DevTools - 334 offline-capable developer tools in one place

URL: `https://dudetools.top`

First comment:

> Hi HN, I built DUDE-DevTools because I kept bouncing between a dozen browser tabs and small utilities for JSON, JWT, regex, hashing, timestamps and encoding. I wanted one workspace where I could also chain them (for example: decode Base64, parse the JSON, extract a field, hash it).
>
> What it is: 334 developer tools, 277 of which run in the browser. It is an offline-capable PWA at https://dudetools.top and a Windows desktop app. The desktop-only tools (things that need local files or Windows APIs) are in the desktop build. There is an optional self-hosted Hub for sync, and an Android preview.
>
> What is different: tools can be composed into pipelines, and everything is one app rather than a set of unrelated pages. DevToys, IT-Tools and DevUtils are mature and I use ideas from all three; the trade-offs are different. DevToys covers Windows, macOS and Linux with an extension SDK. IT-Tools is an easy-to-self-host web app. DevUtils is a native macOS app. (Checked 2026-12-09 against their READMEs and sites.)
>
> Privacy: the browser tools run client-side. There is no account, no analytics and no tracking. The Windows installer is unsigned for now, so SmartScreen will warn; the release notes explain how to proceed and give checksums.
>
> Tech: Angular 22 (standalone components, signals), Tailwind v4, a service worker for offline use, Electron for the desktop app. MIT licensed: https://github.com/arahman200165/DUDE-DevTools
>
> It is early (alpha). I would value feedback on which tools are missing, which are wrong, and whether the pipelines are understandable.

Edit the comment to what is true on the day. Delete any sentence you cannot stand behind.

### 4.5 Reddit

Rules apply to every subreddit: read the sidebar and the pinned posts on the day; follow the site-wide guideline that self-promotion should be a small share of your activity (the "10 percent" rule of thumb: most of what you post and comment should not be about your own project); use a real account with a history; do not cross-post the same text to many subreddits on the same day; never ask for votes; reply to comments. If a subreddit's rules forbid self-promotion or require a specific thread or flair, follow that, or skip it. These subreddit notes are not verified against the current rules; verify each one.

| Subreddit | Fit and what to check |
|---|---|
| r/SideProject | Designed for project showcases. Usually the best first Reddit post. Check the posting rules and flair. |
| r/opensource | Open-source project announcements are the norm. Check the rules on self-promotion and require a licence link. |
| r/selfhosted | **Only for the Hub, and only if its rules allow it.** The main product is not self-hosted server software. Post about the Hub (what it is, how it installs, what it syncs), not about the tool set. Read the rules on new projects, AI-assisted projects and self-promotion first; if unsure, skip. |
| r/webdev | Often restricts self-promotion to a weekly or Showoff thread. Check for a "Showoff Saturday" style thread rather than a top-level post. |
| r/programming | Mostly for articles and discussion; direct product posts are commonly removed. Skip unless you have an article worth reading (for example a write-up of the prerender approach). |
| r/devtools | Check that it exists, is active and allows product posts before writing anything. |
| r/angular, r/electronjs | Only with a technical angle (for example, how a registry-driven app generates its routes), not an advert. Check the rules. |

Post text for r/SideProject and r/opensource (title plus body):

> **Title:** I built DUDE-DevTools, an open-source developer toolbox that runs offline in the browser and on Windows
>
> **Body:** I wanted one place for the small utilities I use all day (JSON, JWT, regex, hashes, timestamps, encoding) that works offline and does not send my data anywhere. DUDE-DevTools has 334 tools (277 run in the browser) and lets you chain tools into pipelines.
>
> - Web (offline-capable PWA): https://dudetools.top
> - Windows app (unsigned installer, Scoop manifest): GitHub Releases
> - Source (MIT): https://github.com/arahman200165/DUDE-DevTools
>
> No account, no tracking; tools run client-side. It is early, so I would like to know which tools you reach for that are missing, and what is confusing about the pipelines. Happy to answer questions about how it is built (Angular 22, Tailwind v4, Electron, a registry that generates the sidebar, search and routes).

Post text for r/selfhosted (Hub only, if allowed):

> **Title:** DUDE-DevTools Hub: an optional self-hosted sync server for a developer-tools workspace
>
> **Body:** The Hub is an optional Windows service that syncs settings and data between your devices for DUDE-DevTools. It is MIT licensed. Install and security notes: <link to the Hub documentation>. The main app works without it. Feedback on the setup and the threat model is welcome.

Edit to match the Hub documentation as shipped; do not describe features that are not in the release.

### 4.6 dev.to and Hashnode launch post outline

Targets: https://dev.to and https://hashnode.com. Rules to check: each site's content guidelines, whether canonical URLs are supported (set the canonical to the post's home if you publish on both), and the tag limits. Do not copy the Show HN comment word for word; write something useful on its own, as a short article.

Outline (about 600 to 900 words):

1. Title: "Why I built a developer toolbox that runs offline" (or a technical angle that stands alone, such as "A registry-driven Angular app: adding a tool without touching the shell").
2. The problem: scattered tabs and utilities, data pasted into unknown servers.
3. What it is: one paragraph and one screenshot or the demo GIF.
4. Pipelines: one worked example of chaining three tools, with the result.
5. Privacy model: what runs client-side, what does not, and what the Hub is for.
6. How it is built: Angular 22 signals and standalone components, the manifest-per-tool registry that generates the sidebar, search and routes, a service worker for offline use, Electron for desktop.
7. Honest limits: alpha, unsigned Windows installer, no macOS or Linux build, no plugin marketplace.
8. Links: site, repository, release. Ask a specific question for feedback.
9. Tags: `webdev`, `opensource`, `angular`, `productivity` (check the current tag rules).

### 4.7 Discord and Slack communities

1. Find communities where the topic is on-topic (Angular, Electron, open-source, indie developers). Join and take part before posting anything about your own project.
2. Look for a showcase or self-promotion channel. If there is none, do not post. Never send unsolicited direct messages.
3. Read the rules, ask a moderator if unsure, and post once.
4. Text: two or three sentences from the short description, the site link and an ask for feedback. Do not paste the long texts.
5. If the community has a rule that links must be accompanied by context, add one sentence on what you want feedback on.

## 5. Search Console and Bing

The full steps, with the DNS and HTTPS prerequisites, are in [DOMAIN_RUNBOOK.md](DOMAIN_RUNBOOK.md) (section 5, "Search engines"). In short:

1. Google Search Console: add `https://dudetools.top` as a property, verify it (the DNS TXT record is the most durable), and submit `https://dudetools.top/sitemap.xml`.
2. Bing Webmaster Tools: add the site (importing it from Search Console is the quickest route) and submit the same sitemap.
3. In Search Console, use URL Inspection on `/`, `/tools` and one or two `/tools/<id>` pages, and select "Request indexing". Do not request indexing for every page.
4. Run Google's Rich Results Test and PageSpeed Insights on a few tool pages and record the result in `PHASE32DX_ACCEPTANCE.md`.
5. Confirm `https://dudetools.top/robots.txt` contains the `Sitemap:` line and that it does not block the pages.

## 6. What to watch afterwards

Check weekly for the first month, then monthly.

1. **Indexing coverage.** In Search Console, Pages report: how many of the sitemap's URLs are indexed, and the reasons for any not indexed ("Discovered, currently not indexed", "Crawled, currently not indexed", duplicate or canonical problems). New sites commonly take weeks to be indexed; do not resubmit repeatedly.
2. **Thin-content warnings.** About 40 tool pages have hand-written copy; the rest are derived from a template ([PD-209](PHASE32DX_PLAN.md#pd-209--page-copy-an-optional-literal-only-seo-manifest-field-derived-by-default)). If Search Console reports thin, duplicate or low-quality content on the derived pages, consider marking those pages `noindex`. That is an evidence-based decision to take after the data comes in, with a dated entry; do not do it in advance.
3. **The `.top` TLD.** Some spam filters and platforms treat the TLD with suspicion. Watch for links being blocked or flagged, mail from the domain going to spam, and posts being filtered. If a venue rejects the link, appeal politely or use the GitHub repository link instead.
4. **Social unfurls.** After the social image is deployed, test each platform's own tool and re-scrape after any change to the Open Graph tags:
   - LinkedIn: Post Inspector, https://www.linkedin.com/post-inspector/
   - Facebook: Sharing Debugger, https://developers.facebook.com/tools/debug/
   - X: there is no official card validator any more; post a link in a draft or a private test post and look at the card.
   - Discord: paste the link in a private channel or a test server and check the embed.
   - Also check Slack and a messaging app you use.
5. **Search results.** Search `site:dudetools.top` and the product name; check titles and descriptions look right.
6. **Repository.** Issues, discussions, stars and traffic (Insights, then Traffic) for the first referrals. Answer issues quickly: first impressions matter more than the count.

## 7. Tracking table

Fill in after each post. Keep failures too; they are useful.

| Channel | Date posted | Link | Result |
|---|---|---|---|
| | | | |
| | | | |
| | | | |
| | | | |
| | | | |
| | | | |
