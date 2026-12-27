# AGENTS.md

## Branches

- The default branch is `develop` (not `main`). Base branches and pull requests on it.

## Commits and pull requests

- Use [Conventional Commits](https://www.conventionalcommits.org/) for **commit messages** and
  **PR titles**: `<type>[optional scope]: <description>`, e.g. `feat: add goat profile page`,
  `fix(develop): register signal handlers before the ready message`, `chore: bump dependencies`.
- Allowed types (checked on PR titles by `.github/workflows/pr-title.yml`): `feat`, `fix`, `perf`,
  `refactor`, `docs`, `test`, `build`, `ci`, `chore`, `revert`, `style`.
- Mark breaking changes with `!` after the type/scope (e.g. `feat(datastore)!: ...`) and/or a
  `BREAKING CHANGE:` footer.
- PRs may be squash-merged, so the PR title should describe the whole change.

## Before opening a PR

Run what CI runs, in this order, and make sure all of it passes:

```bash
pnpm build
pnpm typecheck
pnpm lint        # oxlint --deny-warnings: warnings fail it
pnpm fmt:check   # fix with: pnpm fmt
pnpm knip        # unused files, exports and dependencies (after pnpm build)
pnpm test
```

Browser tests are skipped when Playwright is not installed. A pull request that changes a published
package also needs a changeset (see "Versions and releases").

## Tests on pull requests

- On a pull request, CI runs the tests that its changes affect (`pnpm test --changed origin/develop`),
  not all of them: the ones that import a changed file, and the ones that use it otherwise
  (`scripts/affected-tests.mjs`, "Affected tests" in CONTRIBUTING.md). Pushes to `develop` run
  every test.
- A test that uses a file of another package, a fixture or an example without importing it must
  name it by a path written as one string (`"../../../examples/blog"`), or its package must depend
  on that project: this is how the script knows that a change there affects the test.
- A change that no rule in `scripts/affected-tests.mjs` knows runs every test. Add a rule there
  for a new kind of file that no test uses, and never one that skips tests that a change can break.
- Test files are `*.test.ts(x)` in `packages/<name>/test` or `scripts/test` (the latter run for
  any change). Change `scripts/affected-tests.mjs` together with `include` in `vitest.config.ts`.
- A test that runs goatly or a package's CLI as a process, or drives a browser, goes in a
  `*.e2e.test.ts(x)` file (`pnpm test:e2e`); every other file is a unit test (`pnpm test:unit`,
  20 s timeouts). See "Development setup" in CONTRIBUTING.md.

## Documentation

- `README.md` and `packages/goatly/README.md` (shown on npm) introduce goatly: keep both short, and
  change them together. The npm one links with full URLs.
- The reference is in `docs/`: a new option, API or limit goes on its page there, and a new page into
  the list in `docs/README.md`. Messages in the code name some pages by their title ("Multiple 404
  pages", "Typed GraphQL"), so both READMEs keep links with these titles.
- The website (`www/`) shows the files of `docs/` and the READMEs of the `@goatly` packages. Its
  sidebar comes from the tables in `docs/README.md` and from the package table in `README.md`: the
  build fails when a page is not in them.
- The website's own pages with text are MDX files in `www/src/pages`. A new feature gets an entry in
  `features.mdx`. The numbers of `benchmarks.mdx` are in `www/src/data/benchmarks.ts`, with their
  source.
- The install size (the chart, its text in both READMEs, `docs/benchmarks.md`, the website) is written
  by `scripts/install-size.mjs` in the release pull request: never edit these numbers by hand.
- Every number in a README has its source in `docs/benchmarks.md` or in
  [goatly-monitor](https://github.com/goatly-org/goatly-monitor). The badges for the code size, the
  complexity and the bundle size are measured on each deployment ("Code metrics" in CONTRIBUTING.md).

## Versions and releases

- Add a changeset to a pull request that changes a published package (`goatly`, `@goatly/*`): a
  Markdown file in `.changeset` with any name (e.g. `.changeset/fix-404-page.md`). `pnpm changeset`
  asks for it interactively; or write it yourself, with the changelog line written for users:

  ```md
  ---
  "goatly": patch
  "@goatly/redact": minor
  ---

  Fix the development 404 page when the site has a path prefix.
  ```

  `pnpm changeset --empty` for a change that needs no release. The Changeset check on pull requests
  fails without one (tests, benchmarks and Markdown files in a package don't count). While the
  packages are at 0.x, a breaking change is a `minor`.

- Never bump versions, write changelogs or publish by hand. Every Sunday, and when started by hand,
  the Version workflow (`scripts/version.mjs`, `changeset version`) opens or updates the release
  pull request (and every push to `develop` updates one that is open),
  which also updates `GOATLY_VERSION` (`packages/goatly/src/node/bootstrap.ts`), `GENERATOR`
  (`packages/goatly/src/node/build/index.ts`), the READMEs' install instructions, and the install
  size; merging it starts the Publish workflow. See CONTRIBUTING.md.
- Keep the release workflows' boundaries when changing them ("Keeping the release workflows safe"
  in CONTRIBUTING.md): no dependency code in a job with write or OIDC permissions, explicit
  permissions on every job, inputs through `env:` rather than `${{ }}` in `run:`, and the checks in
  `scripts/release-pr.mjs` and `scripts/npm-publish.mjs` tightened, never skipped.

## Cross-platform and Bun

- CI on a pull request runs on Linux, with Node and Bun. Windows (Node and Bun) and macOS run on the
  release pull request, and when CI is started by hand: do that for a change that touches files,
  paths or processes. Code must run on all of them under both Node and Bun.
- A new job in `.github/workflows/ci.yml` goes into the `needs` of its `ci-passed` job, the check
  that a pull request needs to be merged.
- Don't assume Linux semantics: paths, line endings (LF is enforced by `.gitattributes`), and
  deleting or renaming files that another handle holds open. Use the helpers in
  `packages/goatly/src/node/utils/fs-retry.ts` for those file operations.
