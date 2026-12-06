# AGENTS.md — apps/web/src/app/core/savesphere/

The client side of SaveSphere (32-SS2, shell exception #15 in `shell/AGENTS.md`). Like `collab/`, `sync/` and `notifications/` this is environment infrastructure: it names no tool and holds no tool state.

## The port

`SAVESPHERE` (`savesphere.token.ts`) is a `SaveSpherePort` (`savesphere.port.ts`): the list, item, trash, restore, needs-review, collection-tree, tag, link, backlink and attachment reads and writes of the Hub's `/api/v1/savesphere` routes with the credential taken out. `available` is synchronous so the route `canMatch` (`savesphere-guards.ts`), the sidebar and the palette can decide without a round trip; when it is false every method rejects with a `SaveSphereError` of kind `unavailable`. Adapters, chosen by `PlatformService.hostKind` in `selectSaveSpherePort`:

- `hub-web-savesphere.adapter.ts` (Hub-served web only): the shared Hub client over the same-origin fetch transport and the owner's cookie session. Writes carry `X-DUDE-CSRF` from `hubCsrf`, the one in-memory holder the Hub admin adapter and boot share. The client chunk loads lazily (`loadHubClient`, a real loader only in the `hub` build), a failed load is not cached, and every failure leaves as a `SaveSphereError`.
- `desktop-savesphere.adapter.ts`: unavailable until Milestone 878 gives the desktop its Agent-owned replica and IPC bridge (PD-169). That milestone replaces the body; the interface does not change.
- `unavailable-savesphere.adapter.ts`: Pages and standalone web.

## Rules

- **Errors are `SaveSphereError`, never a raw client error.** `mapSaveSphereError` classifies by shape (no runtime import of the api-client). Only a plain 400 or 403 shows the Hub's own sentence; every other kind uses a fixed sentence from `savesphere-errors.ts`, so nothing the Hub or the user typed reaches a live region. An unreachable Hub (network, 5xx, 429, a chunk that will not load) is `unreachable`; the UI shows it as a state with Retry.
- **Pure logic stays in pure files** (`savesphere-filters.ts`, `savesphere-view-model.ts`, `savesphere-save-view.ts`, `savesphere-errors.ts`) with specs; `SaveSphereStore` (signals) only orchestrates. Components never call the port.
- **The save state is the PD-164 reducer** (`reduceSaveState` from `@dude/savesphere/save-state`, `web` mode: no `locally saved`). Metadata edits are optimistic on screen, queued one request at a time at the revision the Hub last confirmed (`basedOnRevision`, with `base` so a removed tag survives a merge), failed edits are kept for Retry, and `merged` and `conflict-copied` outcomes are always reported (PD-159). A trashed item is read-only.
- **No private data in browser storage.** Nothing here persists anything; PD-172's per-browser read cache is a separate, opt-in, later piece and must never use the service-worker cache.
- This directory is exempt from the portable-module inventory check (`scripts/check-workspace-inventory.mjs`) the same way `core/hub/` is: it is Hub-facing application code, not a portable package.
