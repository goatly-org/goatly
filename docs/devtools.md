# DevTools: the Datastore panel and the offline CLI

[`little-gatsby-devtools`](../packages/little-gatsby-devtools) shows what is in little-gatsby's
node datastore, the store that `createNode` writes to and GraphQL reads from:

- **Live**, as a "Datastore" panel in [Vite DevTools](https://github.com/vitejs/devtools) while
  `gatsby develop` runs.
- **Offline**, as a CLI for a `.cache` saved by another build, for example a staging server's:
  the same panel in a browser (`serve`), or text and JSON on the command line.

Both only read the store and never change it. The views below are from the repo's
[`examples/blog`](../examples/blog).

![The Datastore panel in the Vite DevTools dock](images/devtools/devtools-dock.png)

## Contents

- [Set up the panel](#set-up-the-panel)
- [Overview](#overview)
- [Nodes](#nodes)
- [Node detail](#node-detail)
- [Live updates](#live-updates)
- [Offline: a saved store](#offline-a-saved-store)
- [How it stays read-only](#how-it-stays-read-only)
- [Words used in the panel](#words-used-in-the-panel)
- [Things to know](#things-to-know)

## Set up the panel

```bash
pnpm add -D little-gatsby-devtools @vitejs/devtools
```

```ts
// gatsby-config.ts
import type { GatsbyConfig } from "gatsby"

const config: GatsbyConfig = {
  vite: async ({ stage }) =>
    stage === "develop"
      ? {
          plugins: [
            (await import("@vitejs/devtools")).DevTools({
              builtinDevTools: { integrations: false, terminals: false },
            }),
            (await import("little-gatsby-devtools")).datastoreInspector(),
          ],
        }
      : {},
}

export default config
```

The imports are inside the function, so builds and query workers never load DevTools. Start
`gatsby develop`, open the site, and open **Datastore** in the DevTools dock (or go to
`/__devtools/`). The panel also works on its own at `/__lg-datastore/`, with links you can share,
e.g. `/__lg-datastore/#/nodes?type=MarkdownRemark`.

The first time a browser connects, DevTools asks for a one-time code that develop prints in the
terminal:

![The one-time code form](images/devtools/datastore-auth.png)

## Overview

![Overview: counts, the data file, files and types](images/devtools/datastore-overview.png)

- **Store, Nodes, Types, Max counter**: which datastore the site uses, how many nodes and types it
  holds, and the highest `internal.counter`.
- **Data file**: the bar splits the bytes written to the store's data file into **live** records
  (the current version of each node) and **garbage** (older versions and deleted nodes, removed
  when the store compacts the file).
- **Pending writes**: node versions still in memory, not yet in the data file.
- **Changed since persist**, **Dirty**: what develop would save on exit. Develop saves the store
  when it stops, so until then the files on disk show the previous run.
- **Log entries**, **Snapshot id**, **Data id**: the saved index (a snapshot plus a log of changes)
  and the data file it belongs to.
- **Structures**: msgpack record shapes shared by all nodes (at most 8,160).
- **Cache**: decoded nodes kept in memory, as of the last refresh.
- **Files** and **Types**: the store's files with their role and size, and every type with its
  count. A type opens its nodes.

With `cacheLayout: "partitioned"` the store is segmented: each run writes its records to new
`segment-*` files and its index changes to new `index-log-<seq>-<snapshot>` files, and never changes
the files of earlier runs. The section is then **Segment files**: their total size split into live
records and garbage (superseded records, and bytes a run wrote without persisting), and the number
of **Segments** instead of the data id. The files list marks segments the index no longer lists
(`stale-segment`, removed by the next persist). Record offsets of a segmented store are positions in
one address space across the segments; a node's **Record** names the segment file and the offset in
it.

For a store other than the logfile store (the SQLite store or a custom one) the panel shows the
counts, types and nodes, without the logfile-specific fields.

## Nodes

![Nodes: one type, with search, filters and paging](images/devtools/datastore-nodes.png)

Pick a type, search ids, and filter by **pending** (a newer version is still in memory) or
**written**. Each row shows the node's parent, its content digest, and the offset and size of its
record in the data file. Pages hold up to 500 rows.

## Node detail

![Node detail: identity, record, children and the value](images/devtools/datastore-node.png)

- **Identity**: type, owner (the plugin that created it), the digest in the store's index next to
  the node's own `internal.contentDigest`, and the parent. A mismatch or a missing parent is
  marked.
- **Record**: where the node is in the data file and its header (the lengths of the id, parent,
  digest and data).
- **Children**: each child, marked when it is missing or names another parent.
- **Value**: the node as a tree. It expands on demand and shows `Date`, `Map`, `Set`, `BigInt`,
  bytes and repeated or circular references as such. Long strings load in full on request.
- **Copy JSON**: the node as JSON.

It follows the system's light or dark mode:

![Node detail in dark mode](images/devtools/datastore-node-dark.png)

## Live updates

While develop runs, the panel checks the store about once a second and refreshes the open view when
something changed (e.g. after you edit a Markdown file). Turn off **Live** to read a node without
it changing under you; the panel then says when there are changes since you paused. **Refresh**
reloads now.

## Offline: a saved store

The CLI reads a site folder, its `.cache`, or the logfile store folder (`.cache/data/logfile`),
in either cache layout. Unpack an archive first:

```bash
mkdir staging && tar xzf staging-cache.tgz -C staging
unzip cache-artifact.zip -d staging   # e.g. a GitHub Actions artifact
```

### The panel

```bash
npx little-gatsby-devtools serve staging
```

It opens the same panel on `localhost:9871` in offline mode: the store as it was last saved,
read-only, without the fields that only make sense while develop runs. The browser it opens is let
in; another browser asks for the one-time code it prints.

![The panel over a saved store](images/devtools/datastore-offline.png)

The note at the top says how the store was last saved: by a completed build, or by develop or a
build that did not finish.

### Commands

| Command            | Prints                                                                   |
| ------------------ | ------------------------------------------------------------------------ |
| `serve <input>`    | the panel in a browser, until Ctrl+C                                     |
| `stats <input>`    | where the store comes from, its counts, bytes and files                  |
| `types <input>`    | the node types with their counts                                         |
| `nodes <input>`    | node rows (`--type`, `--search`, `--offset`, `--limit`; `--all`: NDJSON) |
| `get <input> <id>` | a node's index entry, record and value as JSON (`--path a.b[0]`)         |
| `export <input>`   | every node as NDJSON on stdout (`--type`)                                |

Every command takes `--json`, and `<command> --help` lists its flags. For the blog:

```text
$ little-gatsby-devtools types staging
TYPE               COUNT  INDEX
Directory          4      3
File               3      4
MarkdownRemark     3      5
Site               1      2
SiteBuildMetadata  1      1
SitePlugin         7      0

$ little-gatsby-devtools nodes staging --type MarkdownRemark
ID                                    TYPE            PARENT                                DIGEST        OFFSET  SIZE
ea6d66ff-558c-5e14-98f1-99a861c2e360  MarkdownRemark  ff637d7a-3e23-5cce-8f12-48ad4007b726  9d33545555d9  8,188   671
60ee378c-0a34-5e73-b44a-4cadf3c4e0ad  MarkdownRemark  8da4178c-3bca-5d86-a65a-67ccdb2c2a65  287bf2ae24b2  8,859   569
d0074dcb-f8a4-544f-891e-74d50b93aa89  MarkdownRemark  9b9b1ea8-27ce-537c-9889-7fbbf5dda9ea  c86ed839c559  9,428   788
rows 1–3 of 3

$ little-gatsby-devtools get staging ea6d66ff-558c-5e14-98f1-99a861c2e360 --path frontmatter
id        ea6d66ff-558c-5e14-98f1-99a861c2e360
type      MarkdownRemark
owner     gatsby-transformer-remark
digest    9d33545555d91ab7a781634be10d83d4 (index and contentDigest agree)
parent    ff637d7a-3e23-5cce-8f12-48ad4007b726 (File)
children  0
record    offset 8,188, 671 bytes
path      ["frontmatter"]

{
  "title": "Hello World",
  "date": "2024-01-15T22:12:03.284Z",
  "description": "The first post",
  "tags": [
    "intro",
    "gatsby"
  ]
}
```

`export` pairs well with `jq`:

```bash
little-gatsby-devtools export staging --type MarkdownRemark | jq -r .frontmatter.title
```

Exit codes: `0` ok, `1` a missing id or path or a node that cannot be read, `2` the input could not
be opened (including an archive), `64` a usage error.

The CLI reads the store with the little-gatsby version that wrote it: the one installed next to the
CLI, else the site's own (also when it is installed as `gatsby`), or `--core <dir>`. The site's
own is looked up from the input and the folders above it, and its code runs: for an input you
don't trust, pass `--core <dir>` or install little-gatsby next to the CLI. It reads logfile stores
only; a SQLite store (`nodes.sqlite`) opens in any SQLite tool.

## How it stays read-only

- **In develop**, the panel reads the running store in memory, through little-gatsby's Vite plugin.
  It never opens the store's files, and reading never flushes, fills the cache or writes. A second
  store opened on the same files would truncate what develop has not saved yet.
- **Offline**, the store is opened with `new LogFileDataStore({ dir, readonly: true })`, which
  restores the saved state without changing a byte, and the CLI writes no files at all.

Tests hold both to it: a guard that rejects store-changing calls in the code, a check that every
query leaves the store unchanged, a restart of develop after using the panel that compares the
saved nodes, and a check that every input file is byte-identical after each CLI command.

## Words used in the panel

| Word          | Meaning                                                                                                            |
| ------------- | ------------------------------------------------------------------------------------------------------------------ |
| data file     | `data-<id>` in `.cache/data/logfile`: every node version, appended one after another                               |
| record        | one node version in the data file: a 20-byte header, the id, parent and digest, then the node encoded with msgpack |
| garbage       | records of older versions and deleted nodes, until the store compacts the file                                     |
| segment       | `segment-<id>`: a data file of one run in the `"partitioned"` cache layout, never changed by later runs            |
| index         | `index` (a snapshot) plus `index-log` (changes since): where each node's current record is                         |
| persisted     | what the index describes; develop persists when it stops, a build at its end                                       |
| pending write | a node version still in memory                                                                                     |
| structures    | record shapes msgpack shares between nodes                                                                         |

## Things to know

- The panel is for develop only; builds don't load it.
- DevTools connects over a WebSocket on a port from 9777 (SSE when that is not possible), on
  localhost only.
- The node data may contain secrets from a CMS, which is why DevTools asks for the one-time code.
- `@vitejs/devtools` is pre-1.0: the package needs `~0.8.3`.
