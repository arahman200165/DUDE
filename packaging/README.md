# Packaging: Scoop and WinGet

DUDE-DevTools ships one unsigned NSIS installer (`DUDE-DevTools-Setup-<version>.exe`, built by `electron-builder.yml`) as a draft GitHub release that the owner publishes by hand. This folder holds the Scoop manifest and the WinGet manifest set for that installer (PD-214). Microsoft Store listing and code signing are deferred entirely (PD-215).

| Path | What it is |
| --- | --- |
| `scoop/dude-devtools.json` | Scoop manifest (`checkver` on GitHub releases, `autoupdate` from `SHA256SUMS.txt`). |
| `winget/manifests/a/arahman200165/DUDE-DevTools/<version>/` | WinGet manifest set (schema 1.12.0), laid out like microsoft/winget-pkgs. |
| `../scripts/update-packaging-manifests.mjs` | Rewrites both for a release; tested by `scripts/update-packaging-manifests.spec.mjs`. |
| `../.github/workflows/winget.yml` | Optional automation: submits each published release to winget-pkgs. |

The committed version `2.0.0` and the all-zero hashes are placeholders (releases are `v2.0.<commit-count>`); the update script replaces them.

## Install (users)

```powershell
# Scoop, straight from this repository
scoop install https://raw.githubusercontent.com/arahman200165/DUDE-DevTools/master/packaging/scoop/dude-devtools.json

# WinGet, once the package has been accepted into microsoft/winget-pkgs
winget install arahman200165.DUDE-DevTools
```

If the owner later creates a bucket repository (`arahman200165/scoop-dude-devtools`), copy `scoop/dude-devtools.json` into its `bucket/` folder and users run `scoop bucket add dude-devtools https://github.com/arahman200165/scoop-dude-devtools` then `scoop install dude-devtools`.

Both routes run the unsigned installer and Windows asks for administrator approval (UAC). The app then keeps itself current through its own updater, so `scoop update` and `winget upgrade` are optional.

## Why Scoop runs the installer instead of extracting it

Scoop's idiomatic route for an electron-builder NSIS package is portable extraction (`#/dl.7z` plus `Expand-7zipArchive "$dir\$PLUGINSDIR\app-64.7z"`, `bin` and `shortcuts`, no `persist` because user data lives in `%APPDATA%`). This manifest instead runs the installer silently (`/S`, which chooses the Standard preset for the current user) and removes it through its registered uninstaller (`uninstaller.script`, which reads the quiet uninstall command under the key `ef47d369-a39c-5a35-9b27-64f3c69eb8a6`, electron-builder's UUIDv5 of the appId `top.dudetools`, silent uninstall keeps settings and data). PD-214 also calls for a silent NSIS install. Extraction was rejected because the installer owns setup the app does not redo at runtime:

- File associations and the "Open with DUDE-DevTools" Explorer entries are written only by `build/installer.nsh` (protocol registration alone happens at runtime through `setAsDefaultProtocolClient`). A portable copy would silently lose them.
- The resident Device Agent autostart (an HKCU Run value and a per-user scheduled task) points into the install directory, and the installer's update and uninstall steps stop and clean it up. Scoop's versioned app folders would leave it pointing at a stale path after an update, and a running agent locks the files Scoop needs to replace.
- The installer carries the optional Hub installer in `resources`, writes the Add or Remove Programs entry and keeps one install location, so the in-app updater and a Scoop install do not fight over two copies.

The trade-off: Scoop cannot give a portable, UAC-free, shimmed install, and the installer, not Scoop, decides where the app lives (`%LOCALAPPDATA%\Programs\DUDE-DevTools` for the current user). The Scoop copy of the installer under `apps\dude-devtools` is only the download cache.

## Owner checklist for each release

1. Publish the draft release on GitHub (the installer and `SHA256SUMS.txt` must be attached; the file name is `DUDE-DevTools-Setup-<version>.exe`).
2. Download `SHA256SUMS.txt`, then run `node scripts/update-packaging-manifests.mjs --version <version> --sums SHA256SUMS.txt` (the version may be omitted when the sums file has one setup line). It rewrites the Scoop manifest and moves the WinGet folder to the new version.
3. Commit the changes under `packaging/`. Scoop users get the new version through `checkver`/`autoupdate` in a bucket, or from the raw manifest on `master`.
4. WinGet:
   - First submission is manual. Either run `wingetcreate submit packaging/winget/manifests/a/arahman200165/DUDE-DevTools/<version>` (needs a GitHub token) or fork `microsoft/winget-pkgs` and open a PR that adds the folder at `manifests/a/arahman200165/DUDE-DevTools/<version>/`. Validate first with `winget validate --manifest <folder>`.
   - The `ProductCode` in the installer manifest is derived from electron-builder's rule, not yet checked against a real install. After installing a build, confirm it with `reg query HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall /s /f DUDE-DevTools` and correct it before submitting.
   - Automation for later releases: `.github/workflows/winget.yml` runs `vedantmgoyal9/winget-releaser` on `release: published`. It needs a fork of `microsoft/winget-pkgs` under your account and a repository secret `WINGET_TOKEN`. Use a classic personal access token with `public_repo` (and `workflow`) scope: that action's README says fine-grained tokens are not supported. Without the secret the workflow exits with a notice and does nothing. It requires one version already in winget-pkgs, hence the manual first submission.

## Unsigned installer notes

The installer has no Authenticode signature, so Windows SmartScreen shows "Windows protected your PC" until reputation builds (More info, then Run anyway), and Defender may scan it more strictly. winget-pkgs accepts unsigned installers, but its validation pipeline can flag them for manual review, which may slow the first approval. Scoop and WinGet both verify the SHA-256 from `SHA256SUMS.txt`, so the hash guards integrity, not publisher identity. Code signing and a Microsoft Store listing are deferred and unscheduled (PD-215).
