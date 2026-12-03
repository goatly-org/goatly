# Contributing

Thanks for contributing to goatly!

## Development setup

Requirements: Node.js 22 (≥ 22.22.3), 24 (≥ 24.11.1) or newer, and pnpm (the version is pinned in `package.json` via `packageManager`).

For the GraphQL engine ([`@goatly/wasm`](packages/goatly-wasm)), which runs every query: Rust
(stable, [rustup](https://rustup.rs)) and its `wasm32-unknown-unknown` target
(`rustup target add wasm32-unknown-unknown`). Without them `pnpm build` skips `goatly-engine.wasm`
with a warning, and goatly can't run queries (or the tests that do) until it is built; CI builds and
tests it (`cargo fmt --check` and `cargo test` in `packages/goatly-wasm/crate`).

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
[Publish workflow](.github/workflows/publish.yml) gets a short-lived npm token through OIDC, so no
npm token is stored anywhere, and npm adds provenance to every version. Each package on npmjs.com
trusts `goatly-org/goatly` and the workflow file `publish.yml` (Settings, Trusted publishing), and
its Publishing access is "Require two-factor authentication and disallow tokens". Keep that file
name, and keep `repository` in the packages' `package.json` (npm checks it against the repository
the provenance names).

`goatly` is the only unscoped package; the others are in the `@goatly` scope, the
[npm organization goatly](https://www.npmjs.com/org/goatly), where only its members can publish.
Scoped packages are private unless published with public access, so each of them has
`"publishConfig": { "access": "public" }`.

The `0.1.0` of each package on npm is an empty placeholder (it reserved the name `goatly` and set up
trusted publishing); the first release is `0.1.1`.

### Releases

1. Run the [Version workflow](.github/workflows/version.yml) from the Actions tab, on the default
   branch: pick the bump (`patch`, `minor`, `major` or `prerelease`) or type an exact version, and
   optionally the packages (all by default). It opens a pull request `chore(release): <version>`
   that sets the new `version` in each package's `package.json`, and goatly's in `GOATLY_VERSION`
   (`packages/goatly/src/node/bootstrap.ts`) and `GENERATOR` (`packages/goatly/src/node/build/index.ts`).
   `goatly` depends on `@goatly/wasm` at its exact version (`workspace:*`, which packing turns into
   that version), so the two move together. Its description lists the other files that mention the
   old version (install instructions in the READMEs): update those that should name the new one on
   its branch, then merge it. GitHub starts no workflows for a pull request the workflow opened; the
   Publish workflow runs CI. The same script runs locally, with Node only:

   ```bash
   node scripts/version.mjs patch --dry-run                   # what it would change
   node scripts/version.mjs minor --only @goatly/redact       # one package
   node scripts/version.mjs prerelease --preid rc             # 0.1.1 → 0.1.2-rc.0 → 0.1.2-rc.1
   node scripts/version.mjs 1.0.0                             # an exact version
   ```

2. Once it is merged, run the Publish workflow from the Actions tab, on the default branch (its
   "dry run" box builds and packs without staging). It runs CI on that commit, builds the packages
   with Rust (the published `@goatly/wasm` ships `dist/goatly-engine.wasm`, so people who install
   goatly need no Rust), stages every package whose version isn't on npm yet
   ([staged publishing](https://docs.npmjs.com/staged-publishing): not public yet), and tags each
   one `<name>@<version>` (e.g. `@goatly/wasm@0.1.1`). Prereleases (`1.0.0-beta.1`) get the
   dist-tag `next` instead of `latest`.
3. Approve the staged versions with 2FA, which publishes them: on npmjs.com (Staged Packages, in
   your account; several at once in a batch), or with `npm stage list` and
   `npm stage approve <id>`. Approve `@goatly/wasm` before `goatly`, or both together:
   `goatly` depends on its exact version. To drop a staged version, reject it
   (`npm stage reject <id>`) and delete its tag (`git push --delete origin <name>@<version>`).

If a run fails partway, re-run its failed jobs: they skip what is on npm, and a version the first
attempt staged fails again with "already staged" (approve it).

### Setting up a new package

npm only adds a trusted publisher to a package that is already on npm, so a new package's first
version comes from a maintainer's machine, shortly before its first release. With npm 11.15.0 or
later, logged in (`npm login`) to an npm account with two-factor authentication that can publish in
the npm organization goatly:

```bash
node scripts/npm-publish.mjs bootstrap --dry-run  # what it would do
node scripts/npm-publish.mjs bootstrap
```

For each package that is not on npm yet, it publishes `0.0.0-bootstrap` (dist-tag `bootstrap`) and
makes the package trust `publish.yml` for `npm stage publish` only (`npm trust github`, which asks for 2FA: npm offers to skip it
for 5 minutes). Then release it **within 2 days** (npm expires a trusted publisher that hasn't
published by then), and on npmjs.com set its Publishing access to "Require two-factor
authentication and disallow tokens".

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
