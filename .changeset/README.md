# Changesets

Each Markdown file in this folder is a changeset: which packages a pull request changes, how much
(patch, minor or major), and the line for their changelogs. Add one to a pull request that changes
a published package (`goatly`, `@goatly/*`):

```bash
pnpm changeset          # asks for the packages, the bump and the summary
pnpm changeset --empty  # a change that needs no release (refactoring, build setup)
```

On every push to `develop`, the Version workflow turns the changesets into the release pull request
(`chore(release): <version>`); merging it stages the new versions on npm. See "Releases" in
[CONTRIBUTING.md](../CONTRIBUTING.md), and [changesets.dev](https://changesets.dev) for the tool.

`config.json` notes, as JSON has no comments:

- `fixed`: goatly and the `@goatly/*` packages are released together, at one version.
- `bumpVersionsWithWorkspaceProtocolOnly`: keeps the packages' `"goatly": "*"` peer ranges as they
  are. Without it, a prerelease (which `*` does not match) would pin them to that prerelease.
- `onlyUpdatePeerDependentsWhenOutOfRange`: without it, a minor release of a package would make
  each package that has it as a peer dependency a major release (only matters without `fixed`).
- `changedFilePatterns`: changes to tests, benchmarks and Markdown files in a package don't need a
  changeset (the Changeset check on pull requests).
- `privatePackages`: examples, fixtures and private packages (`private: true`) are not versioned.

The Version workflow checks that `changeset version` changes only versions, changelogs and
changesets (`scripts/release-pr.mjs`): an option that makes it change more (dependency ranges,
other files) needs that check taught too.
