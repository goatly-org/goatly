# Contributing

Thanks for contributing to goatly!

## Development setup

Requirements: Node.js 22 (≥ 22.22.3), 24 (≥ 24.11.1) or newer, and pnpm (the version is pinned in `package.json` via `packageManager`).

For the WebAssembly side of the page queries ([`goatly-wasm`](packages/goatly-wasm)):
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

`goatly` depends on `goatly-wasm` (`workspace:*`, which `pnpm publish` turns into
the exact version), so the two are published together, at matching versions:

```bash
GOATLY_WASM_REQUIRED=1 pnpm build  # fails instead of skipping goatly-data.wasm without Rust
pnpm -r publish                    # goatly-wasm before goatly
```

- Publish from a machine or CI job with Rust and the `wasm32-wasip1-threads` target (see
  [Development setup](#development-setup)): the published `goatly-wasm` ships the compiled
  `dist/goatly-data.wasm`, so people who install goatly need no Rust. `prepack` refuses to pack
  `goatly-wasm` without it.
- Don't publish `goatly` alone with a version of `goatly-wasm` that isn't on the
  registry: its install would fail. If `goatly-wasm` is installed but can't be loaded,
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
