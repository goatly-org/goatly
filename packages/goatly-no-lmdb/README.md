# @goatly/no-lmdb

Not published to npm yet: it is published once a maintainer sets it up (see
[Setting up a new package](../../CONTRIBUTING.md#setting-up-a-new-package)), and its first release
is 0.1.0, the version the setup below asks for. Once `"private"` is removed from its package.json,
that first release is the Version workflow with bump `minor` and only `@goatly/no-lmdb`
(`node scripts/version.mjs minor --only @goatly/no-lmdb`): a `patch` bump, the default, takes it
from 0.0.0 to 0.0.1, which `^0.1.0` doesn't match (nor does an exact version such as goatly's).

A stand-in for the `lmdb` package that `gatsby-core-utils` (used by most Gatsby plugins) installs,
for [goatly](../goatly) sites. A site's
package manager installs it as gatsby-core-utils' `lmdb` through an override. Its `open()` hands
gatsby-core-utils' database (the remote files `fetchRemoteFile` downloaded, and its mutexes) to
goatly's SQLite store, `.cache/data/gatsby-core-utils.sqlite`: the same store goatly uses itself, so
worker threads and child processes that plugins start, and scripts, share it. Nothing else of lmdb
is provided.

It drops lmdb 2.5.3, its native binaries, msgpackr 1.12, node-addon-api, ordered-binary,
weak-lru-cache and lmdb's install script: about 12 MB. It has no dependencies and no install script,
and works with goatly 0.1.1 and later.

## Setup

Put the entry in the workspace root, run one normal install and commit the lockfile. Every form is
scoped to gatsby-core-utils, so packages that need the real lmdb (Parcel's cache, a site's own
lmdb) keep it.

| Package manager (verified versions)           | Where                                         | Entry                                                           |
| --------------------------------------------- | --------------------------------------------- | --------------------------------------------------------------- |
| npm 10.9.9, 11.21.3; Bun 1.4.0+ (1.4.4)       | package.json `overrides`                      | `"gatsby-core-utils": { "lmdb": "npm:@goatly/no-lmdb@^0.1.0" }` |
| pnpm 10 (10.28.0), 11 (11.29.0), 12 (12.26.0) | pnpm-workspace.yaml `overrides`               | `"gatsby-core-utils>lmdb": "npm:@goatly/no-lmdb@^0.1.0"`        |
| pnpm 9 (9.15.9)                               | package.json `"pnpm": { "overrides": { … } }` | `"gatsby-core-utils>lmdb": "npm:@goatly/no-lmdb@^0.1.0"`        |
| Yarn 1 (1.22.22)                              | package.json `resolutions`                    | `"**/gatsby-core-utils/lmdb": "npm:@goatly/no-lmdb@^0.1.0"`     |
| Yarn 4 (4.9.2, 4.19.0)                        | package.json `resolutions`                    | `"gatsby-core-utils/lmdb": "npm:@goatly/no-lmdb@^0.1.0"`        |

npm, next to goatly's `"gatsby": "$gatsby"` override:

```sh
npm pkg set 'overrides.gatsby=$gatsby' 'overrides.gatsby-core-utils.lmdb=npm:@goatly/no-lmdb@^0.1.0'
```

pnpm 10 and later (pnpm-workspace.yaml):

```yaml
overrides:
  "gatsby-core-utils>lmdb": "npm:@goatly/no-lmdb@^0.1.0"
allowBuilds:
  lmdb: false # installed only without the override
  msgpackr-extract: false
peerDependencyRules:
  allowAny: [gatsby]
```

pnpm 12 then warns that the `lmdb` permission matched no dependency: the override applied.

Never use:

- a global `"lmdb"` entry: it breaks Parcel's cache and the site's own lmdb, and npm stops with
  EOVERRIDE when lmdb is a direct dependency
- npm's `"-"`: ETARGET
- a relative `file:` directory with npm: it leaves dangling links
- the Yarn keys with pnpm: `Cannot parse the "…" selector` (ERR_PNPM_INVALID_SELECTOR before pnpm 12)

A frozen install (`npm ci`, `pnpm install --frozen-lockfile`, `yarn --immutable`) fails until the
lockfile was updated with the new entry. A private registry or mirror must serve
`@goatly/no-lmdb`.

## Check it

`npx gatsby info` (goatly releases after 0.3.1) lists, under `gatsby-core-utils storage`, the lmdb
each copy of gatsby-core-utils gets: `lmdb is @goatly/no-lmdb 0.1.0` once the override applies,
`lmdb is lmdb 2.5.3` when it does not (a wrong place for the entry, Bun before 1.4, npm keeping the
lockfile's lmdb).

## Opting out

- Install level: remove the entry and reinstall. lmdb is then installed again, and goatly still
  keeps gatsby-core-utils' data in SQLite. npm keeps the stand-in until node_modules and the lockfile
  are deleted: `npm pkg delete overrides.gatsby-core-utils && rm -rf node_modules package-lock.json && npm install`.
  On pnpm 11 and later, keep `lmdb: false` under `allowBuilds`.
- Runtime level (goatly releases after 0.3.1): also set `GOATLY_CORE_UTILS_STORAGE=lmdb` (in the
  environment or the site's `.env`, the same for every command): gatsby-core-utils then uses lmdb in
  every thread, as under Gatsby (Node.js only), in `.cache/data/gatsby-core-utils`. Each store starts
  empty, so switching downloads remote files again.

## Errors

The messages that start with `GOATLY_CORE_UTILS_STORAGE` come from goatly releases after 0.3.1.

| Message                                                                                                 | Fix                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `@goatly/no-lmdb: lmdb.open(…) was called by a package other than gatsby-core-utils` (`GOATLY_NO_LMDB`) | The override applies to every package: scope it to gatsby-core-utils (see Setup) and reinstall.                                             |
| `@goatly/no-lmdb: GOATLY_CORE_UTILS_STORAGE=lmdb needs the real lmdb` (`GOATLY_NO_LMDB`)                | Remove the override and reinstall, or unset `GOATLY_CORE_UTILS_STORAGE`.                                                                    |
| `@goatly/no-lmdb: … goatly … cannot be found from …` (`GOATLY_NO_LMDB`)                                 | Run the script or process from the site's directory, or remove the override.                                                                |
| `@goatly/no-lmdb: "gatsby" in … is gatsby …, not goatly` (`GOATLY_NO_LMDB`)                             | Gatsby needs the real lmdb: remove the override and reinstall.                                                                              |
| `@goatly/no-lmdb: goatly … has no SQLite store for gatsby-core-utils` (`GOATLY_NO_LMDB`)                | Update goatly.                                                                                                                              |
| `GOATLY_CORE_UTILS_STORAGE is "…"` (`GOATLY_CORE_UTILS_STORAGE_INVALID`)                                | Use `sqlite` (the default) or `lmdb`.                                                                                                       |
| `GOATLY_CORE_UTILS_STORAGE=lmdb makes gatsby-core-utils use the lmdb package, but: …`                   | Remove the override and reinstall (npm: delete node_modules and package-lock.json), run with Node.js, or unset `GOATLY_CORE_UTILS_STORAGE`. |
| `GOATLY_CORE_UTILS_STORAGE=lmdb: could not clear the mutexes in .cache/data/gatsby-core-utils`          | Delete that directory (remote files are downloaded again).                                                                                  |
| `GOATLY_CORE_UTILS_STORAGE=lmdb: no gatsby-core-utils 3.8 or later was found` (a warning)               | If a build waits forever for a remote file, delete `.cache/data/gatsby-core-utils`.                                                         |
