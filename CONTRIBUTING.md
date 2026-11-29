# Contributing

Thanks for contributing to goatly!

## Development setup

Requirements: Node.js 22 (≥ 22.22.3), 24 (≥ 24.11.1) or newer, and pnpm (the version is pinned in `package.json` via `packageManager`).

For the WebAssembly side of the page queries ([`@goatly/wasm`](packages/goatly-wasm)):
Rust (stable, [rustup](https://rustup.rs)) and its `wasm32-wasip1-threads` target
(`rustup target add wasm32-wasip1-threads`). Without them `pnpm build` skips `goatly-data.wasm` with a
warning and builds run every page query in JS; CI builds and tests it (`cargo fmt --check` and
`cargo test` in `packages/goatly-wasm/crate`).

```bash
pnpm install
pnpm build          # build the packages
pnpm test           # vitest (unit + e2e build of examples/blog)
pnpm typecheck      # TypeScript
pnpm lint           # oxlint
pnpm fmt            # oxfmt (CI runs pnpm fmt:check)
```

Browser tests (scripts, client navigation) are skipped when Playwright is not installed.

Before opening a pull request, make sure `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm fmt:check`
and `pnpm test` pass, as CI runs all of them. CI also runs `pnpm build` and `pnpm test` on Windows
and macOS (Node 24): code that touches files should not assume Linux semantics (paths, line endings,
deleting or renaming files another handle holds open – see `src/node/utils/fs-retry.ts` in
`packages/goatly`).

## Publishing

The packages are published from GitHub Actions with
[npm trusted publishing](https://docs.npmjs.com/trusted-publishers): the
[Publish workflow](.github/workflows/publish.yml) (run it from the Actions tab, on the default
branch) gets a short-lived npm token through OIDC, so no npm token is stored anywhere. Each package
on npmjs.com trusts `goatly-org/goatly` and the workflow file `publish.yml` (Settings, Trusted
publishing): keep that file name, and keep `repository` in the packages' `package.json` (npm checks
it against the repository the provenance names once this repository is public).

`goatly` is the only unscoped package; the others are in the `@goatly` scope, the
[npm organization goatly](https://www.npmjs.com/org/goatly), where only its members can publish.
Scoped packages are private unless published with public access, so each of them has
`"publishConfig": { "access": "public" }`.

For now the workflow only publishes `0.1.0` of each package in `packages/`: an empty placeholder
([`scripts/npm-reserve.mjs`](scripts/npm-reserve.mjs)) that reserves the name `goatly` and sets up
trusted publishing for the `@goatly/*` packages. The first release is `0.1.1` (npm never takes a
version twice).

### Setting up a new package

npm only adds a trusted publisher to a package that is already on npm, so a new package's first
version comes from a maintainer's machine. With npm 11.15.0 or later, logged in (`npm login`) to an
npm account with two-factor authentication that can publish in the npm organization goatly:

```bash
node scripts/npm-reserve.mjs bootstrap --dry-run  # what it would do
node scripts/npm-reserve.mjs bootstrap
```

For each package that is not on npm yet, it publishes `0.0.0-bootstrap` (dist-tag `bootstrap`) and
makes the package trust `publish.yml` (`npm trust github`, which asks for 2FA: npm offers to skip it
for 5 minutes). Then, **within 2 days** (npm expires a trusted publisher that hasn't published by
then), run the Publish workflow: it publishes `0.1.0` of each package through trusted publishing,
which validates the trusted publisher. After that, on npmjs.com, set each package's Publishing access
to "Require two-factor authentication and disallow tokens".

### Releases

`goatly` depends on `@goatly/wasm` (`workspace:*`, which `pnpm publish` turns into
the exact version), so the two are published together, at matching versions:

```bash
GOATLY_WASM_REQUIRED=1 pnpm build  # fails instead of skipping goatly-data.wasm without Rust
pnpm -r publish                    # @goatly/wasm before goatly
```

- Publish from a machine or CI job with Rust and the `wasm32-wasip1-threads` target (see
  [Development setup](#development-setup)): the published `@goatly/wasm` ships the compiled
  `dist/goatly-data.wasm`, so people who install goatly need no Rust. `prepack` refuses to pack
  `@goatly/wasm` without it.
- Don't publish `goatly` alone with a version of `@goatly/wasm` that isn't on the
  registry: its install would fail. If `@goatly/wasm` is installed but can't be loaded,
  goatly warns once and runs every page query in JS.

## Commit messages and pull request titles

We use the [Conventional Commits](https://www.conventionalcommits.org/) style for **commit messages**
and **pull request titles**:

```
<type>[optional scope]: <description>
```

Common types:

| Type       | Use for                                                   |
| ---------- | --------------------------------------------------------- |
| `feat`     | A new feature                                             |
| `fix`      | A bug fix                                                 |
| `perf`     | A performance improvement                                 |
| `refactor` | A code change that neither fixes a bug nor adds a feature |
| `docs`     | Documentation only                                        |
| `test`     | Adding or fixing tests                                    |
| `build`    | Build system or dependencies                              |
| `ci`       | CI configuration                                          |
| `chore`    | Other changes that don't touch source or tests            |

The scope is optional and names the affected area, e.g. a package or subsystem. Mark breaking changes
with `!` after the type/scope and/or a `BREAKING CHANGE:` footer.

Examples:

```
feat: compat for styled-components, SSR and express
fix(develop): register signal handlers before the ready message
perf(build): pipeline query running and page rendering
docs: add CONTRIBUTING.md
feat(datastore)!: rename the datastore option
```

Since pull requests may be squash-merged, the PR title should describe the change as a whole and
follow the same format. A CI check (`.github/workflows/pr-title.yml`) validates PR titles.
