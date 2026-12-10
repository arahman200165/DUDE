# Domain runbook: moving the public site to dudetools.top

Status: **owner-run. Nothing in this document is automated.** An agent or a CI job cannot do these steps: they need the registrar account, the GitHub account and the owner's search-console logins. Do them once, in the order below.

This is the Track C2 deliverable of [Phase 32-DX](PHASE32DX_PLAN.md). The decision it implements is PD-206 (the public domain is `dudetools.top` on GitHub Pages; the github.io site is retired). Do not start it until the code side (Track C1: `apps/web/public/CNAME`, production `baseHref` `/`, no spa-github-pages redirect) is merged and deployed, or the site will break at the new origin.

Names used below: GitHub account `arahman200165`, repository `DUDE-DevTools`, site `https://dudetools.top`.

## Before you start

- The repository has been renamed to `DUDE-DevTools` and the latest `master` deploy is green.
- You can log in to the registrar for `dudetools.top` and to the GitHub account `arahman200165`.
- Allow up to 24 hours for DNS to settle and up to an hour afterwards for the HTTPS certificate. Most changes take minutes.

## 1. Verify the domain for the GitHub account (do this first)

Verifying the domain on the account stops anyone else from claiming it on their own Pages site if your DNS records ever lapse (a "domain takeover").

1. On GitHub, open **Settings** (your account, not the repository) then **Pages**.
2. Choose **Add a verified domain** and enter `dudetools.top`.
3. GitHub shows a TXT record. At the registrar, create:
   - Name/host: `_github-pages-challenge-arahman200165` (some registrars want the full `_github-pages-challenge-arahman200165.dudetools.top`)
   - Type: `TXT`
   - Value: the code GitHub displays
4. Back in GitHub, choose **Verify**. If it fails, wait a few minutes and retry. Leave the TXT record in place afterwards; GitHub re-checks it periodically.

## 2. DNS records at the registrar

1. Remove conflicting records on the apex (`@`) and `www`: registrar parking pages, forwarding or "URL redirect" records, any existing `A`, `AAAA` or `CNAME` that does not point to GitHub. Parking records are the usual reason the check in step 3 fails.
2. Add four `A` records on the apex (`@`):

   | Type | Name | Value |
   |---|---|---|
   | A | `@` | `185.199.108.153` |
   | A | `@` | `185.199.109.153` |
   | A | `@` | `185.199.110.153` |
   | A | `@` | `185.199.111.153` |

3. Add four `AAAA` records on the apex (`@`):

   | Type | Name | Value |
   |---|---|---|
   | AAAA | `@` | `2606:50c0:8000::153` |
   | AAAA | `@` | `2606:50c0:8001::153` |
   | AAAA | `@` | `2606:50c0:8002::153` |
   | AAAA | `@` | `2606:50c0:8003::153` |

4. Add the `www` record:

   | Type | Name | Value |
   |---|---|---|
   | CNAME | `www` | `arahman200165.github.io` |

   The target is the owner-level `github.io` host. Do not add a repository path (`/DUDE-DevTools`) and do not use a trailing path or protocol. GitHub redirects `www.dudetools.top` to the apex once the custom domain is set.
5. TTL: use 300 seconds (5 minutes) while setting up so mistakes are cheap to fix. After everything works for a day, raise it to 3600 or the registrar default.
6. Do not add a `CNAME` on the apex; apex names take `A`/`AAAA` records (or an ALIAS/ANAME, which this setup does not need).

These addresses are GitHub's published Pages addresses. If a check fails later, compare them with GitHub's "Managing a custom domain for your GitHub Pages site" documentation in case they changed.

## 3. Repository Settings: Pages

1. Open the repository **Settings**, then **Pages**.
2. Under **Build and deployment**, set **Source** to **GitHub Actions**. The CI `deploy` job in `.github/workflows/ci.yml` publishes with `actions/deploy-pages`, so no branch is selected.
3. Under **Custom domain**, enter `dudetools.top` and choose **Save**. GitHub runs a DNS check.
4. Wait for the check to pass (a green tick: "DNS check successful"). With Actions deployment the custom domain set here is the authoritative one. The `apps/web/public/CNAME` file shipped in the build output should contain the same value, but it does not override this setting, and removing it from the build does not remove the domain.
5. When the certificate is issued, **Enforce HTTPS** becomes selectable. Tick it. If it is greyed out, wait and see [Troubleshooting](#7-troubleshooting).
6. Re-run the `deploy` job (or push to `master`) once so the site is published with the domain in place.

## 4. What happens to the old URLs

- `https://arahman200165.github.io/DUDE-DevTools/` redirects to `https://dudetools.top/`. After the repository rename, the old `https://arahman200165.github.io/DUDE/` path also redirects (GitHub keeps repository-rename redirects), but do not rely on that for long; update any bookmarks and links.
- The old address cannot be unpublished while a custom domain is set. The redirect is the intended end state.
- Web storage does not carry across origins. IndexedDB, local storage and service-worker caches belong to the old origin and stay there; the new site starts clean. This is accepted (PD-206): there is no export, import or bridge. If you need anything from the old origin, export it from the old site before step 3.
- Any installed PWA on the old origin stays on the old origin. Install again from `https://dudetools.top/`.

## 5. Search engines

### Google Search Console

1. Open Search Console and choose **Add property**, then **Domain** (not "URL prefix").
2. Enter `dudetools.top`. Google shows a TXT record; add it at the registrar on the apex (`@`) and choose **Verify**.
3. Open **Sitemaps** and submit `https://dudetools.top/sitemap.xml`. Status should become "Success" with a discovered-URL count close to the number of public pages.
4. Open **URL inspection**, inspect `https://dudetools.top/`, and choose **Request indexing**. Repeat for 3 to 5 tool pages, for example `https://dudetools.top/tools/json`, `/tools/base64` and two more popular tools.
5. Check back after a few days under **Pages** for "Crawled - currently not indexed" and "Discovered - currently not indexed". Both are normal at first for a new domain.

### Bing Webmaster Tools (optional)

Not required: Bing discovers the sitemap from the `Sitemap:` line in `robots.txt`. An account (sign in with the same Google account, then **Import** from Search Console) adds manual sitemap submission and indexing reports; set it up if Bing indexing is slow.

1. Open Bing Webmaster Tools and choose **Import** from Google Search Console (easiest), or **Add a site** and verify with a DNS TXT/CNAME record at the registrar.
2. Under **Sitemaps**, submit `https://dudetools.top/sitemap.xml`.

## 6. Verification checklist

Run from any machine after the records have propagated. Replace nothing; the commands are literal.

1. **A records.**

   ```powershell
   Resolve-DnsName dudetools.top -Type A
   ```
   ```sh
   nslookup -type=A dudetools.top
   ```
   Expect exactly the four `185.199.108.153` to `185.199.111.153` addresses and nothing else.

2. **AAAA records.**

   ```powershell
   Resolve-DnsName dudetools.top -Type AAAA
   ```
   Expect the four `2606:50c0:800x::153` addresses.

3. **www.**

   ```powershell
   Resolve-DnsName www.dudetools.top -Type CNAME
   ```
   Expect `NameHost` `arahman200165.github.io`.

4. **Domain verification TXT.**

   ```powershell
   Resolve-DnsName _github-pages-challenge-arahman200165.dudetools.top -Type TXT
   ```
   Expect the code GitHub gave you.

5. **HTTPS and headers.**

   ```sh
   curl -I https://dudetools.top/
   ```
   Expect `HTTP/2 200`, `server: GitHub.com` and a `content-type: text/html` line. A certificate error means HTTPS is not ready yet.

6. **HTTP redirects to HTTPS.**

   ```sh
   curl -I http://dudetools.top/
   ```
   Expect `301` with `location: https://dudetools.top/` (once Enforce HTTPS is on).

7. **www redirects to the apex.**

   ```sh
   curl -I https://www.dudetools.top/
   ```
   Expect `301` with `location: https://dudetools.top/`.

8. **Old URL redirects.**

   ```sh
   curl -I https://arahman200165.github.io/DUDE-DevTools/
   ```
   Expect `301` with `location: https://dudetools.top/`.

9. **Crawler files.**

   ```sh
   curl -I https://dudetools.top/sitemap.xml
   curl https://dudetools.top/robots.txt
   ```
   Expect `200` for the sitemap, and a `Sitemap: https://dudetools.top/sitemap.xml` line in `robots.txt`.

10. **A direct tool page.** In a fresh browser profile, open `https://dudetools.top/tools/json` directly. It should load with no redirect flash, and a view-source of the page should show a unique `<title>` and visible body text.

## 7. Troubleshooting

- **"Domain does not resolve to the GitHub Pages server" / DNS check unsuccessful.** Re-run the checks in section 6. The usual causes: a leftover parking `A`/`AAAA`/`CNAME` record, a registrar "URL forwarding" setting, a typo in an address, or propagation delay (wait, then use **Remove** and re-save the custom domain to retry the check). Use `Resolve-DnsName dudetools.top -Type A -Server 1.1.1.1` to bypass your local resolver cache.
- **Certificate pending; "Enforce HTTPS" is greyed out.** GitHub requests a certificate only after the DNS check passes. It can take up to an hour, occasionally longer. If it stalls for more than a day, remove the custom domain, save, wait a minute, add it again. CAA records at the registrar must allow `letsencrypt.org` or be absent.
- **Domain shows "already taken" or the verification fails.** Another account or repository holds the domain. Complete step 1 (verification) and check that no other repository's Pages settings use it.
- **404 on the apex after a green check.** The `deploy` job has not run since the domain was set. Re-run it from the Actions tab.
- **`.top` reputation.** Some mail and web filters, link scanners and chat apps treat the `.top` TLD cautiously, because it is cheap and commonly abused. Effects to watch for: link previews (unfurls) not rendering in Discord, Slack or LinkedIn; the site flagged by a corporate filter; slow first indexing. Test an unfurl on Discord and LinkedIn after launch, check Search Console's **Security issues** report, and keep the TXT/ownership records tidy. If it becomes a real problem, the domain decision (PD-206) can be revisited by adding a second domain; the app does not depend on the name.
- **Mixed content or broken assets after the move.** The production `baseHref` must be `/`. If assets 404 under `/DUDE-DevTools/` paths, the Track C1 change is not deployed yet.

## Done when

- Every command in section 6 returns the expected result.
- `https://dudetools.top/` loads over HTTPS with Enforce HTTPS ticked.
- Search Console shows the sitemap as submitted and successfully read (Bing is optional; see above).

Record the date you completed the steps in the [Phase 32-DX plan](PHASE32DX_PLAN.md) owner checklist.
