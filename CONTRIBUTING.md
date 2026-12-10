# Contributing to DUDE-DevTools

Thanks for helping. DUDE-DevTools is a local-first developer toolbox: hundreds of small, client-side tools (formatters, converters, encoders, inspectors and more) that run in your browser at [dudetools.top](https://dudetools.top) as an installable, offline-capable PWA, and in a Windows desktop app. Nothing you paste into a tool is sent to a server unless the tool says so.

Please read the [Code of Conduct](CODE_OF_CONDUCT.md) first. It applies to every issue, pull request and discussion.

## Prerequisites

- Node.js `^24.15.0`
- npm `11.19.0`

These come from the `engines` field in `package.json`.

## Setup

```sh
git clone https://github.com/arahman200165/DUDE-DevTools.git
cd DUDE-DevTools
npm ci
npm start
```

`npm start` rebuilds the shared packages in watch mode and runs `ng serve`. Open the printed local URL.

## Before you open a pull request

Run the gates the CI runs:

```sh
npm test               # shared packages, then the web unit tests
npm run lint           # eslint, package boundaries, design-token lint, theme contrast, inventory
npm run check:generated   # generated registry/theme files are up to date
```

If `check:generated` fails, run `npm run generate:registry` and commit the result. Never hand-edit generated files (`tool-definitions.ts`, `theme.generated.css`, `appearance-axes.generated.ts`, the tables in `SECURITY.md`).

## Adding a tool

Read [`ADDING_A_TOOL.md`](ADDING_A_TOOL.md). It is a step-by-step recipe worked against the real `base64` tool.

The one rule: **adding or changing a tool must never require editing `apps/web/src/app/shell/`, `apps/web/src/app/core/routing/app.routes.ts`, or any other core/shell file.** A tool owns its metadata in `packages/tool-registry/src/tools/<id>/<id>.manifest.ts`, its lazy UI bindings in `apps/web/src/app/tools/<id>/`, and its portable transform logic and tests in the package that owns it. The sidebar, search, command palette and routes are generated from the manifests. If the recipe ever forces you into the shell, that is an architecture bug: open an issue.

Have an idea but do not want to build it? Open a [tool request](https://github.com/arahman200165/DUDE-DevTools/issues/new?template=tool_request.yml).

## Conventions in short

- **Categories are closed.** There are exactly eight: `data`, `text`, `encoding`, `security`, `date-time`, `web`, `developer`, `documents`. A tool's literal name can mislead (Color Converter is `encoding`). Check the [domain and category map](docs/delivery/ROADMAP.md#domain-and-category-map) before proposing anything new.
- **Dependency-minimal.** Prefer native Web APIs (`URLSearchParams`, `crypto.randomUUID`, `BigInt`, `Intl.*`) over libraries. Add a small library only for logic that is genuinely easy to get subtly wrong. See the [dependency philosophy](docs/architecture/SYSTEM_ARCHITECTURE.md#dependency-philosophy).
- **Theme tokens only.** Dark is the default, but every colour must work in every theme, contrast mode and palette. No raw Tailwind palette colours (`text-red-400`, `bg-white`), no hex values in templates or stylesheets, no opacity modifier on a text colour, and `text-on-*` (never `text-bg`) on filled surfaces. See [Theme](docs/product/UX_SPEC.md#theme), [Color System](docs/product/UX_SPEC.md#color-system) and [Accessibility](docs/product/UX_SPEC.md#accessibility).
- **Test the logic, not the coverage.** Unit-test every tool's pure transform. Do not add component or end-to-end tests just to raise a number. See the [testing strategy](docs/delivery/QUALITY_AND_RELEASE.md#testing-strategy).
- **Destructive actions follow a contract.** Anything that changes files, processes, the registry or a database needs the [Destructive-Action Contract](docs/architecture/SECURITY_ARCHITECTURE.md#destructive-action-contract): a two-step preview and confirm, no incidental triggering, consequence tagging and a confirmation-boundary test.
- **Persisted state is scoped and stable.** Persisted keys and tool IDs never change. Entity shape evolves through its codec in `@dude-devtools/persistence`. See [Data, Persistence and Synchronization](docs/architecture/DATA_SYNC_ARCHITECTURE.md).

More detail for each area is in `AGENTS.md` and the nested `AGENTS.md` files under `apps/` and `packages/`. They are written for coding agents but are accurate for people too. Product direction lives in [`docs/DUDE_PRD.md`](docs/DUDE_PRD.md).

## Commit messages and pull requests

The maintainer commits directly to `master` with messages like `Milestone N: <Tool Name>`. That is the maintainer's convention and you do not need to follow it. Pull requests from contributors are squash-merged, so any clear message is fine; the PR title becomes the commit subject.

Keep a pull request to one tool or one fix. Include screenshots for UI changes.

## Reporting bugs and requesting tools

Use the [issue templates](https://github.com/arahman200165/DUDE-DevTools/issues/new/choose): a bug report, or a tool request. Search existing issues first. For questions and ideas, use [Discussions](https://github.com/arahman200165/DUDE-DevTools/discussions).

## Security issues

Do not open a public issue for a vulnerability. Report it privately through GitHub's "Report a vulnerability" button on the repository's Security tab (private vulnerability reporting). Note that `SECURITY.md` is a generated capability and network-access disclosure, not a vulnerability policy.

## License

By contributing you agree that your work is released under the repository's [MIT License](LICENSE).
