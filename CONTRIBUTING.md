# Contributing

Thanks for contributing to little-gatsby!

## Development setup

Requirements: Node.js 22 (≥ 22.22.3), 24 (≥ 24.11.1) or newer, and pnpm (the version is pinned in `package.json` via `packageManager`).

For the WebAssembly side of the page queries ([`little-gatsby-wasm`](packages/little-gatsby-wasm)):
Rust (stable, [rustup](https://rustup.rs)) and its `wasm32-wasip1-threads` target
(`rustup target add wasm32-wasip1-threads`). Without them `pnpm build` skips `lg-data.wasm` with a
warning and builds run every page query in JS; CI builds and tests it (`cargo fmt --check` and
`cargo test` in `packages/little-gatsby-wasm/crate`).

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
and `pnpm test` pass, as CI runs all of them.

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
