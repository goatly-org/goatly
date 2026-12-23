# DevTools

[`@goatly/devtools`](../packages/goatly-devtools) shows what is in goatly's node datastore, the
store that `createNode` writes to and GraphQL reads from. Use it to see why a query finds no node,
what a plugin created, or what a staging build had in its cache.

- **Live**, as a "Datastore" panel in [Vite DevTools](https://github.com/vitejs/devtools) while
  `gatsby develop` runs.
- **Offline**, as a CLI for a `.cache` saved by another build, for example a staging server's: the
  same panel in a browser (`serve`), or text and JSON on the command line.

Both only read the store and never change it. The screenshots are of
[`examples/blog`](../examples/blog).

![The Datastore panel in the Vite DevTools dock](images/devtools/devtools-dock.png)

- [Set up the panel](#set-up-the-panel)
- [The views](#the-views): [Overview](#overview), [Nodes](#nodes), [Node detail](#node-detail)
- [Live updates](#live-updates)
- [Offline: a saved store](#offline-a-saved-store): [the panel](#the-panel), [commands](#commands)
- [How it stays read-only](#how-it-stays-read-only)
- [Words used in the panel](#words-used-in-the-panel)
- [Good to know](#good-to-know)

## Set up the panel

```bash
pnpm add -D @goatly/devtools @vitejs/devtools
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
            (await import("@goatly/devtools")).datastoreInspector(),
          ],
        }
      : {},
}

export default config
```

The imports are inside the function, so builds and query workers never load DevTools. Start `gatsby
develop`, open the site, and open **Datastore** in the DevTools dock (or go to `/__devtools/`). The
panel also works on its own at `/__goatly-datastore/`, with links you can share, e.g.
`/__goatly-datastore/#/nodes?type=MarkdownRemark`.

The first time a browser connects, DevTools asks for a one-time code that develop prints in the
terminal:

![The one-time code form](images/devtools/datastore-auth.png)

## The views

### Overview

![Overview: counts, the segment files, files and types](images/devtools/datastore-overview.png)

| Field                                | What it shows                                                                                                                                           |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Store, Nodes, Types, Max counter** | Which datastore the site uses, how many nodes and types it holds, and the highest `internal.counter`.                                                   |
| **Segment files**, **Segments**      | The total size of the segment files and their number. The bar splits the size into **live** records (the current version of each node) and **garbage**. |
| **Pending writes**                   | Node versions that are still in memory, not yet in a segment file.                                                                                      |
| **Changed since persist**, **Dirty** | What develop would save on exit. Develop saves the store when it stops, so until then the files on disk show the previous run.                          |
| **Log entries**, **Snapshot id**     | The saved index: a snapshot plus a log of changes.                                                                                                      |
| **Structures**                       | msgpack record shapes that all nodes share (at most 8,160).                                                                                             |
| **Cache**                            | Decoded nodes kept in memory, as of the last refresh.                                                                                                   |
| **Files**, **Types**                 | The store's files with their role and size, and every type with its count. A type opens its nodes.                                                      |

Garbage is superseded records, deleted nodes, and bytes that a run wrote without persisting. It goes
away when the store compacts its segments. Each run writes its records to new `segment-*` files and
its index changes to new `index-log-<seq>-<snapshot>` files, and never changes the files of earlier
runs.

The files list marks segments the index no longer lists (`stale-segment`, removed by the next
persist). Record offsets are positions in one address space across the segments; a node's **Record**
names the segment file and the offset in it.

For a store other than the logfile store (the SQLite store or a custom one) the panel shows the
counts, types and nodes, without the logfile-specific fields.

### Nodes

![Nodes: one type, with search, filters and paging](images/devtools/datastore-nodes.png)

Pick a type, search ids, and filter by **pending** (a newer version is still in memory) or
**written**. Each row shows the node's parent, its content digest, and the offset and size of its
record in the segment files. Pages hold up to 500 rows.

### Node detail

![Node detail: identity, record, children and the value](images/devtools/datastore-node.png)

- **Identity**: type, owner (the plugin that created it), the digest in the store's index next to
  the node's own `internal.contentDigest`, and the parent. A mismatch or a missing parent is marked.
- **Record**: which segment file holds the node, where in it, and its header (the lengths of the id,
  parent, digest and data).
- **Children**: each child, marked when it is missing or names another parent.
- **Value**: the node as a tree. It expands on demand and shows `Date`, `Map`, `Set`, `BigInt`,
  bytes and repeated or circular references as such. Long strings load in full on request.
- **Copy JSON**: the node as JSON.

It follows the system's light or dark mode:

![Node detail in dark mode](images/devtools/datastore-node-dark.png)

## Live updates

While develop runs, the panel checks the store about once a second and refreshes the open view when
something changed (e.g. after you edit a Markdown file). Turn off **Live** to read a node without it
changing under you; the panel then says when there are changes since you paused. **Refresh** reloads
now.

## Offline: a saved store

The CLI reads a site folder, its `.cache`, or the logfile store folder (`.cache/data/logfile`), in
either cache layout. Unpack an archive first:

```bash
mkdir staging && tar xzf staging-cache.tgz -C staging
unzip cache-artifact.zip -d staging   # e.g. a GitHub Actions artifact
```

### The panel

```bash
npx @goatly/devtools serve staging
```

It opens the same panel on `localhost:9871` in offline mode: the store as it was last saved,
read-only, without the fields that only make sense while develop runs. The browser it opens is let
in; another browser asks for the one-time code it prints.

![The panel over a saved store](images/devtools/datastore-offline.png)

The note at the top names the folder and the goatly version that wrote the store. It also says so when
the store was last saved by develop or by a build that did not finish.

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
$ goatly-devtools types staging
TYPE               COUNT  INDEX
Directory          4      3
File               3      4
MarkdownRemark     3      5
Site               1      2
SiteBuildMetadata  1      1
SitePage           8      6
SitePlugin         7      0

$ goatly-devtools nodes staging --type MarkdownRemark
ID                                    TYPE            PARENT                                DIGEST        OFFSET  SIZE
ea6d66ff-558c-5e14-98f1-99a861c2e360  MarkdownRemark  ff637d7a-3e23-5cce-8f12-48ad4007b726  9d33545555d9  8,264   671
d0074dcb-f8a4-544f-891e-74d50b93aa89  MarkdownRemark  9b9b1ea8-27ce-537c-9889-7fbbf5dda9ea  c86ed839c559  8,935   788
60ee378c-0a34-5e73-b44a-4cadf3c4e0ad  MarkdownRemark  8da4178c-3bca-5d86-a65a-67ccdb2c2a65  287bf2ae24b2  9,723   569
rows 1–3 of 3

$ goatly-devtools get staging ea6d66ff-558c-5e14-98f1-99a861c2e360 --path frontmatter
id        ea6d66ff-558c-5e14-98f1-99a861c2e360
type      MarkdownRemark
owner     gatsby-transformer-remark
digest    9d33545555d91ab7a781634be10d83d4 (index and contentDigest agree)
parent    ff637d7a-3e23-5cce-8f12-48ad4007b726 (File)
children  0
record    offset 8,264, 671 bytes (segment-my0nqmc1-67f9894e at 8,264)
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
goatly-devtools export staging --type MarkdownRemark | jq -r .frontmatter.title
```

| Exit code | Meaning                                                        |
| --------- | -------------------------------------------------------------- |
| `0`       | It worked.                                                     |
| `1`       | An id or path is missing, or a node cannot be read.            |
| `2`       | The input could not be opened (e.g. because it is an archive). |
| `64`      | A usage error.                                                 |

### Which goatly it uses

The CLI reads the store with the goatly version that wrote it: the one installed next to the CLI,
else the site's own (also when it is installed as `gatsby`), or the one of `--core <dir>`.

The site's own is looked up from the input and the folders above it, **and its code runs**. For an
input that you don't trust, pass `--core <dir>` or install goatly next to the CLI.

The CLI reads logfile stores only. A SQLite store (`nodes.sqlite`) opens in any SQLite tool.

## How it stays read-only

- **In develop**, the panel reads the running store in memory, through goatly's Vite plugin. It
  never opens the store's files, and reading never flushes, fills the cache or writes. A second
  store opened on the same files would truncate what develop has not saved yet.
- **Offline**, the store is opened with `new LogFileDataStore({ dir, readonly: true })`, which
  restores the saved state without changing a byte, and the CLI writes no files at all.

Tests hold both to it: a guard that rejects store-changing calls in the code, a check that every
query leaves the store unchanged, a restart of develop after using the panel that compares the saved
nodes, and a check that every input file is byte-identical after each CLI command.

## Words used in the panel

| Word          | Meaning                                                                                                        |
| ------------- | -------------------------------------------------------------------------------------------------------------- |
| segment       | `segment-<id>` in `.cache/data/logfile`: node versions one run appended, never changed by later runs           |
| record        | one node version in a segment: a 20-byte header, the id, parent and digest, then the node encoded with msgpack |
| garbage       | records of older versions and deleted nodes, until the store compacts their segments                           |
| index         | `index` (a snapshot) plus `index-log` (changes since): where each node's current record is                     |
| persisted     | what the index describes; develop persists when it stops, a build at its end                                   |
| pending write | a node version still in memory                                                                                 |
| structures    | record shapes msgpack shares between nodes                                                                     |

## Good to know

- The panel is for develop only; builds don't load it.
- DevTools connects over a WebSocket on a port from 9777 (SSE when that is not possible), on
  localhost only.
- The node data may contain secrets from a CMS, which is why DevTools asks for the one-time code.
- `@vitejs/devtools` is pre-1.0: the package needs `~0.8.3`.
