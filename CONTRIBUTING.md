# Contributing

Thanks for contributing to goatly! There are several ways to help:

- **Report a bug**, or a Gatsby 5 site or plugin that doesn't work on goatly:
  [open an issue](https://github.com/goatly-org/goatly/issues/new/choose).
- **Suggest a feature** in an issue before you write a large pull request, so that we can agree on it
  first.
- **Send a pull request.** The [development setup](#development-setup) and the
  [title format](#commit-messages-and-pull-request-titles) are below, and a change of a published package
  needs a [changeset](#changesets).

## Development setup

Requirements: Node.js 22 (≥ 22.22.3), 24 (≥ 24.11.1) or newer, and pnpm (the version is pinned in `package.json` via `packageManager`).

```bash
pnpm install
pnpm build          # build the packages
pnpm test           # vitest: the unit and the end-to-end tests
pnpm test:unit      # the unit tests (seconds)
pnpm test:e2e       # the end-to-end tests: builds, develop servers, browsers (minutes)
pnpm typecheck      # TypeScript
pnpm lint           # oxlint
pnpm fmt            # oxfmt (CI runs pnpm fmt:check)
pnpm knip           # unused files, exports and dependencies (knip.jsonc; run it after pnpm build)
```

Browser tests (scripts, client navigation) are skipped when Playwright is not installed.

The output of a test is shown only when the test fails: its console, what goatly's reporter
prints in tests that use `test/helpers.ts`, and the stderr of the processes it runs with
`execFile` from `test/exec.ts`. `pnpm test --silent=false` shows all of it, and is what shows the
output of a test that never ended (its worker crashed, or the run was stopped while it hung).
Run processes with `execFile` rather than `execFileSync`: without `stdio`, `execFileSync` copies
the process's stderr into the output of every run, and with it, the stderr is lost when the
process succeeds and the test then fails on its output.

The tests are two Vitest projects, by the name of the file:

- `e2e`, `*.e2e.test.ts(x)` (`pnpm test:e2e`): tests that run goatly or a package's CLI as a
  process (`build`, `develop`, `serve` of a fixture, an example or a site the test writes), or
  drive a browser. 120 seconds per test and hook.
- `unit`, every other test file (`pnpm test:unit`): tests of the modules in the test's process,
  also with worker threads or a short process of their own (`node -e` to load a module, `tsc`).
  20 seconds per test and hook; a test that is slow by design sets its own timeout.

What a test does decides, not what it imports (unit tests use helpers from `e2e-helpers.ts` too).
A unit test file holds no end-to-end test: move those into a `.e2e.test.ts` file of their own
(`cache-runfiles.test.ts` and `cache-runfiles.e2e.test.ts`). An e2e file may keep fast tests of the
feature it runs. `pnpm test:watch` watches the unit tests.

Test files run at the same time, so a server that a test starts needs a port that no other test
file uses: a test that finds another file's server on its port fails on what that server answers.
Get it from `freePort()` in `packages/goatly/test/e2e-helpers.ts`, never write a fixed one. And
wait for what a test needs rather than for a fixed time (`expect.poll`, a file or message that the
fixture writes when it gets there): a machine under load takes longer than any time chosen.

Before opening a pull request, make sure `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm fmt:check`,
`pnpm knip` and `pnpm test` pass, as CI runs all of them, and add a changeset if it changes a
published package ("Changesets" below). The check "CI passed" sums up its jobs. CI also
runs `pnpm build` and `pnpm test` on Windows and macOS (Node 24) for the release pull request, and
when it is started by hand (Actions > CI > Run workflow, or
`gh workflow run ci.yml --ref <branch>`): code that touches files should not assume Linux semantics
(paths, line endings, deleting or renaming files another handle holds open – see
`src/node/utils/fs-retry.ts` in `packages/goatly`).

### Affected tests

On a pull request, CI runs the tests that its changes affect instead of all of them:
`pnpm test --changed origin/develop` (`pnpm test --changed` for the changes that are not committed
yet). Pushes to `develop` and runs of the CI workflow started by hand run every test.

`vitest --changed` finds the tests that import a changed file. Most of the test time is in tests
that use files they don't import (they run a package's build on a fixture or on an example), so
`scripts/affected-tests.mjs` adds those:

| Change                                                               | Tests that run                               |
| -------------------------------------------------------------------- | -------------------------------------------- |
| A package (not its tests, benchmarks and Markdown)                   | All tests of the packages whose tests use it |
| A fixture, an example                                                | All tests of the packages whose tests use it |
| A test, or a module that tests import                                | The tests that import it                     |
| Another file in a package's `test` directory                         | All tests of the package                     |
| The lockfile, a `package.json`, `patches`, the CI workflow           | All tests                                    |
| A file that the script doesn't know                                  | All tests                                    |
| Documentation, `www`, release scripts and workflows, linter settings | None                                         |

The tests in `scripts/test` run for any change: the script knows what the tests of a package use,
and nothing about a test anywhere else. A command whose filters match no test file fails
(`vitest --changed` alone would pass).

The tests of a package use the package and its fixtures, the examples, fixtures and packages that
a module in its `test` directory names by a path (`"../../../examples/blog"`,
`"../../goatly/bin/goatly.js"`), and the `workspace:` dependencies of all of these. A module in
the `test` directory of another package that they name (`"../../goatly/test/e2e-helpers"`) is
read like one of their own. So write such a path as one string: a test that builds it from parts
(`path.join(root, "examples", name)`) is not found when the example changes.

The script reads only the paths to packages, fixtures and examples. A test of a package that reads
another file of the repository (a script, a workflow, a page of `docs`) needs a rule there.

## Code metrics

`pnpm metrics` (after `pnpm build`) measures the code, with `scripts/metrics.mjs`:

- **First-load JavaScript**: what the browser loads for the home page of `examples/blog`, with gzip:
  React, goatly's runtime, and the code of the page.
- **Core code**: the lines of `packages/goatly` (`src` and `bin`), without blank lines and comments.
  The `@goatly` packages are counted separately. Type declarations in `types` are not counted.
- **Test code**: the same for the tests of all packages and scripts, without fixtures.
- **Complexity**: the functions of the packages with a
  [cyclomatic complexity](https://oxc.rs/docs/guide/usage/linter/rules/eslint/complexity) above 20,
  as oxlint counts it.

On a pull request, the Metrics workflow compares them with the base branch. The table is in the
summary of its run. It warns when the first-load JavaScript grows by more than 1 kB, and on each
function above the limit that is new or got more complex. A warning doesn't block the merge. Functions
that were above the limit before are not reported: split them when you change them anyway.

The badges in the README show the numbers of `develop`. The Pages workflow measures them on each
deployment of the website and publishes them at `https://goatlyjs.org/badges/`.

## Install size

`node scripts/install-size.mjs` measures a fresh `npm install` of the latest Gatsby 5 and the latest
goatly on npm, and writes the result to the chart and the text of both READMEs, `docs/benchmarks.md`
and the website. Run it on Linux with Node.js 22, so that the numbers compare with earlier ones.

The Version workflow does this for every full release ("Releases" below): it installs the package it
built from the release pull request, which npm doesn't have yet, and adds the new numbers to that pull
request. For a prerelease it doesn't measure. If only the measuring fails, the release pull request
still opens, with the numbers of the release before.

## Changesets

A pull request that changes a published package (`goatly`, `@goatly/*`) adds a
[changeset](https://changesets.dev): a Markdown file in `.changeset` that names the packages, the
bump and the line for their changelogs. The summary is what users read in the changelog and the
release notes, so write it for them.

```bash
pnpm changeset          # asks for the packages, the bump (patch, minor, major) and the summary
pnpm changeset --empty  # a change that needs no release (refactoring, build setup)
```

The Changeset check on pull requests fails without one. Changes to a package's tests, benchmarks or
Markdown files don't need one, nor do examples, fixtures, docs, CI and private packages. A pull
request can have several changesets, and you can edit them (or add one to someone else's pull
request) until the release.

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

Releases are driven by [changesets](https://changesets.dev): each pull request that changes a
published package says how (patch, minor or major) and what to put in the changelogs, in a file in
`.changeset` ("Changesets" above). goatly and the `@goatly/*` packages are released together, at one
version (`fixed` in `.changeset/config.json`); while they are at 0.x, a breaking change is a
`minor`, not a `major` (which would release 1.0.0).

1. Every Sunday (06:17 UTC), and when started by hand (Actions > Version > Run workflow), the
   [Version workflow](.github/workflows/version.yml), if `develop` has changesets, runs `changeset version`
   (`scripts/version.mjs`) and opens or updates the release pull request
   `chore(release): <version>`, from the branch `changeset-release/develop`. It sets the new
   `version` in each package's `package.json`, adds the changesets to each package's `CHANGELOG.md`
   and deletes them, and writes goatly's version to `GOATLY_VERSION`
   (`packages/goatly/src/node/bootstrap.ts`), `GENERATOR`
   (`packages/goatly/src/node/build/index.ts`) and, unless it is a prerelease, the install
   instructions in the READMEs. It also measures the new version's install size ("Install size"
   above). Before pushing, it checks that the version step made only its changes ("Keeping the release
   workflows safe" below). Its description shows the new changelog entries
   and lists the other files that mention the old version (benchmarks, which record a past one).
   GitHub starts no
   workflows for a pull request the workflow opened, so the workflow starts CI on the branch,
   with Windows and macOS. Most other jobs run only on `develop`, and "CI passed" waits for them:
   if they fail, re-run them there, and then "Report to the release pull request". Merge once
   "CI passed" is green. A
   push to `develop` doesn't open the release pull request, so merged pull requests wait for the
   next run: start it by hand to release sooner. While the release pull request is open, every push
   to `develop` updates it, so a pull request merged in the meantime is in the release with its
   changelog entry. The branch is rewritten on every run: fix a changelog line in its changeset on
   `develop`, or edit the branch right before merging. To see what the next release would be:

   ```bash
   pnpm changeset status --verbose
   ```

2. Merge the release pull request when you want to release. The push of the new versions starts the
   [Publish workflow](.github/workflows/publish.yml), which releases only from the merge of the
   release pull request (a pull request that adds a package changes a `package.json` too): it builds the packages, stages every package
   whose version isn't on npm yet ([staged publishing](https://docs.npmjs.com/staged-publishing):
   not public yet), tags each one `<name>@<version>` (e.g. `@goatly/redact@0.1.1`) and drafts a
   GitHub release with the changelog entries (one for the packages that share a version, named
   after goatly). Prereleases (`1.0.0-beta.1`) get the dist-tag `next` instead of `latest`. It also
   runs from the Actions tab, on the default branch (its "dry run" box builds and packs without
   staging).
3. Approve the staged versions with 2FA, which publishes them: on npmjs.com (Staged Packages, in
   your account; several at once in a batch), or with `npm stage list` and
   `npm stage approve <id>`. Then publish the draft release (the repository's Releases, or
   `gh release edit <tag> --draft=false`). To drop a staged version, reject it
   (`npm stage reject <id>`), delete its tag (`git push --delete origin <name>@<version>`) and the
   draft release.

If a run fails partway, re-run its failed jobs: they skip what is on npm, and a version the first
attempt staged fails again with "already staged" (approve it).

For prereleases, enter the changesets pre mode on `develop` (in a pull request), and leave it
the same way when the release is ready:

```bash
pnpm changeset pre enter beta   # writes .changeset/pre.json; releases are now 0.4.0-beta.0, beta.1…
pnpm changeset pre exit         # the next release pull request is 0.4.0, with every change since 0.3.x
```

### Keeping the release workflows safe

The release workflows keep the code of the dependencies away from the permissions that matter:

- The Version workflow runs changesets (and oxfmt) in a job that can only read. Its changes leave
  that job as a patch, the only thing the job that pushes takes from it: there,
  `scripts/release-pr.mjs` applies the patch and fails unless it only deletes changesets, adds to
  the packages' changelogs, changes their `version` and writes the new version strings exactly as
  `scripts/version.mjs` does (`scripts/release-lib.mjs`). That job installs nothing, and the
  workflow token can't push changes to `.github/workflows`. CI, which the workflow starts on the
  release branch, has a read-only token. The install size is measured in a job that can only read
  too, because it runs the install scripts of Gatsby's dependencies: the job that pushes takes only
  numbers and versions from it, and `scripts/install-size.mjs` checks them and writes the text. If
  the check of the patch rejects a real release (a new pattern of install instructions, a changesets
  update), teach `scripts/release-lib.mjs` the change; never skip the check.
- The Publish workflow builds and packs without the OIDC permission, and so it builds the addons
  that `@goatly/image` is published with (Rust, linked to the libvips of sharp's
  `@img/sharp-libvips-<platform>` packages from the lockfile, a runner per platform:
  `packages/goatly-image/scripts/platform.mjs`; the pack job fails unless each is there, built for
  its platform). An addon needs the exact version of that package it was built with: its version
  in `@goatly/image`'s `optionalDependencies` is exact, and changing it is a change of the package
  (a changeset), which the next release builds the addons with. The job that has it runs only
  npm and `scripts/npm-publish.mjs`, which checks `release.json` against the packages' `package.json`
  files, and npm only stages: nothing is public before a maintainer approves it with 2FA.
- Every job declares its permissions, no workflow runs on `pull_request_target` or `workflow_run`,
  and inputs reach scripts through environment variables, never through `${{ }}` in their text.

Still read the release pull request before merging it: its diff is the changelog users will read.

### Setting up a new package

A new `@goatly/*` package starts as `"private": true` at version `0.0.0`. It joins the fixed group
when it stops being `private`: the pull request that does that keeps its version at `0.0.0` and adds
a changeset that names it. The Publish workflow skips a package at `0.0.0` (it has had no release),
so merging that pull request stages nothing; the next release pull request gives the package the
version of the others, and merging it releases the package with them.

npm only adds a trusted publisher to a package that is already on npm, so a new package's first
version comes from a maintainer's machine, shortly before its first release (before merging the
release pull request that releases it: until then, the Publish workflow fails and asks for it). With
npm 11.15.0 or later, logged in (`npm login`) to an npm account with two-factor authentication that
can publish in the npm organization goatly:

```bash
node scripts/npm-publish.mjs bootstrap --dry-run  # what it would do
node scripts/npm-publish.mjs bootstrap
```

For each package that is not on npm yet, it publishes `0.0.0-bootstrap` (dist-tag `bootstrap`) and
makes the package trust `publish.yml` for `npm stage publish` only (`npm trust github`, which asks for 2FA: npm offers to skip it
for 5 minutes). Then merge the release pull request **within 2 days** (npm expires a trusted publisher that
hasn't published by then), and on npmjs.com set its Publishing access to "Require two-factor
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
