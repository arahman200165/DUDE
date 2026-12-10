# Packaging: Scoop and WinGet

DUDE-DevTools ships one unsigned NSIS installer (`DUDE-DevTools-Setup-<version>.exe`, built by `electron-builder.yml`) as a draft GitHub release that the owner publishes by hand. This folder holds the **templates** of the Scoop manifest and the WinGet manifest set for that installer (PD-214). Nothing here names a release: CI fills the templates in for every build and attaches the result to the release, so the package managers always follow the latest published release. Microsoft Store listing and code signing are deferred entirely (PD-215).

| Path | What it is |
| --- | --- |
| `scoop/dude-devtools.json` | Scoop manifest template (`checkver` on GitHub releases, `autoupdate` from `SHA256SUMS.txt`). |
| `winget/arahman200165.DUDE-DevTools*.yaml` | WinGet manifest set template (schema 1.12.0, three files). |
| `../scripts/generate-packaging-manifests.mjs` | Fills the templates in for one release into an output folder; tested by `scripts/generate-packaging-manifests.spec.mjs`. |
| `../.github/workflows/winget.yml` | Submits a published release's WinGet manifests to microsoft/winget-pkgs (needs the `WINGET_TOKEN` secret). |

The templates carry the placeholder version `0.0.0` and an all-zero hash, and stay that way (a spec fails if a real version is committed). The generator refuses output that still holds a placeholder.

## How a release reaches Scoop and WinGet

1. The `publish` job in `ci.yml` writes `SHA256SUMS.txt`, runs `node scripts/generate-packaging-manifests.mjs --sums release\SHA256SUMS.txt --version <version> --out release\packaging`, and attaches `dude-devtools.json` and the three `arahman200165.DUDE-DevTools*.yaml` files to the draft release with the installer.
2. When the owner publishes the release, `release/latest/download/dude-devtools.json` now serves that release's Scoop manifest, so `scoop install` and `scoop update` follow it with no commit.
3. Publishing also starts `.github/workflows/winget.yml`. It downloads the release's three WinGet files and runs a pinned, hash-checked `wingetcreate submit`, which forks microsoft/winget-pkgs under the token's account when needed and opens the pull request: "New package" the first time, "New version" after. It skips a version that is already in winget-pkgs or already has an open pull request. **Actions > Publish to WinGet > Run workflow** submits the latest published release (or a given tag) by hand, for example after adding the token.

Releases built before Milestone 953 carry no manifests; the first one WinGet can take is the first release published after it.

## Install (users)

```powershell
# Scoop, from the latest published release (no bucket needed)
scoop install https://github.com/arahman200165/DUDE-DevTools/releases/latest/download/dude-devtools.json

# WinGet, once the package has been accepted into microsoft/winget-pkgs
winget install arahman200165.DUDE-DevTools
```

If the owner later creates a bucket repository (`arahman200165/scoop-dude-devtools`), copy a release's generated `dude-devtools.json` into its `bucket/` folder (its `checkver` and `autoupdate` keep it current there) and users run `scoop bucket add dude-devtools https://github.com/arahman200165/scoop-dude-devtools` then `scoop install dude-devtools`.

Both routes run the unsigned installer and Windows asks for administrator approval (UAC). The app then keeps itself current through its own updater, so `scoop update` and `winget upgrade` are optional.

## Why Scoop runs the installer instead of extracting it

Scoop's idiomatic route for an electron-builder NSIS package is portable extraction (`#/dl.7z` plus `Expand-7zipArchive "$dir\$PLUGINSDIR\app-64.7z"`, `bin` and `shortcuts`, no `persist` because user data lives in `%APPDATA%`). This manifest instead runs the installer silently (`/S`, which chooses the Standard preset for the current user) and removes it through its registered uninstaller (`uninstaller.script`, which reads the quiet uninstall command under the key `ef47d369-a39c-5a35-9b27-64f3c69eb8a6`, electron-builder's UUIDv5 of the appId `top.dudetools`, silent uninstall keeps settings and data). PD-214 also calls for a silent NSIS install. Extraction was rejected because the installer owns setup the app does not redo at runtime:

- File associations and the "Open with DUDE-DevTools" Explorer entries are written only by `build/installer.nsh` (protocol registration alone happens at runtime through `setAsDefaultProtocolClient`). A portable copy would silently lose them.
- The resident Device Agent autostart (an HKCU Run value and a per-user scheduled task) points into the install directory, and the installer's update and uninstall steps stop and clean it up. Scoop's versioned app folders would leave it pointing at a stale path after an update, and a running agent locks the files Scoop needs to replace.
- The installer carries the optional Hub installer in `resources`, writes the Add or Remove Programs entry and keeps one install location, so the in-app updater and a Scoop install do not fight over two copies.

The trade-off: Scoop cannot give a portable, UAC-free, shimmed install, and the installer, not Scoop, decides where the app lives (`%LOCALAPPDATA%\Programs\DUDE-DevTools` for the current user). The Scoop copy of the installer under `apps\dude-devtools` is only the download cache.

## Owner steps

- **Once:** create a classic personal access token with the `public_repo` and `workflow` scopes (`wingetcreate` does not support fine-grained tokens; `workflow` lets it sync a fork whose upstream changes workflow files) and store it as the repository secret `WINGET_TOKEN`. Without the secret the workflow exits with a notice and does nothing.
- **Each release:** publish the draft. Nothing else: no manifest commits.
- **First WinGet pull request:** sign the Microsoft CLA when its bot asks on the pull request, and answer any reviewer questions. `winget install arahman200165.DUDE-DevTools` works once that pull request is merged.
- The `ProductCode` in the installer template is derived from electron-builder's rule (UUIDv5 of the appId), not yet checked against a real install. Confirm it after installing a build with `reg query HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall /s /f DUDE-DevTools` and correct the template if it differs.
- To check a release's manifests by hand: download its three `.yaml` assets into an empty folder and run `winget validate --manifest <folder>`.

## Unsigned installer notes

The installer has no Authenticode signature, so Windows SmartScreen shows "Windows protected your PC" until reputation builds (More info, then Run anyway), and Defender may scan it more strictly. winget-pkgs accepts unsigned installers, but its validation pipeline can flag them for manual review, which may slow the first approval. Scoop and WinGet both verify the SHA-256 from `SHA256SUMS.txt`, so the hash guards integrity, not publisher identity. Code signing and a Microsoft Store listing are deferred and unscheduled (PD-215).
