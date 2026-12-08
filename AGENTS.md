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

Browser tests are skipped when Playwright is not installed.

## Versions and releases

- Never bump versions or publish by hand. Releases go through the Version workflow
  (`scripts/version.mjs`), which also updates `GOATLY_VERSION`
  (`packages/goatly/src/node/bootstrap.ts`) and `GENERATOR` (`packages/goatly/src/node/build/index.ts`),
  and then through the Publish workflow. See CONTRIBUTING.md.

## Cross-platform and Bun

- CI also builds and tests on Windows, on Bun (Linux and Windows), and on macOS when started by
  hand. Code must run on all of them under both Node and Bun.
- Don't assume Linux semantics: paths, line endings (LF is enforced by `.gitattributes`), and
  deleting or renaming files that another handle holds open. Use the helpers in
  `packages/goatly/src/node/utils/fs-retry.ts` for those file operations.
