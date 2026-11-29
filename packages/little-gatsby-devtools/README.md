# little-gatsby-devtools

A [Vite DevTools](https://github.com/vitejs/devtools) "Datastore" panel for `little-gatsby develop`:
the live node store's counts, types, nodes, each node's record, parent, children and value, and for
the built-in logfile store also records, bytes, pending writes and the decoded-node cache. For
logfile stores saved on disk it adds a CLI and the same panel without develop. Both read the store
and never change it. The [DevTools guide](../../docs/devtools.md) shows each view.

## Install and wire up

```bash
pnpm add -D little-gatsby-devtools @vitejs/devtools
```

```ts
// gatsby-config.ts
import type { GatsbyConfig } from "gatsby"

const config: GatsbyConfig = {
  // develop only, imported there: builds and query workers never load DevTools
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

`DevTools()` is the host, `datastoreInspector()` adds the "Datastore" dock; `builtinDevTools` leaves
out the integrations and terminals panels. Start develop: the dock is on the DevTools rail of every
page, and the panel also opens at `/__lg-datastore/`.

Requirements: little-gatsby of this repository, Node.js 22 (≥ 22.22.3), 24 (≥ 24.11.1) or newer, or
Bun 1.4, and `@vitejs/devtools` 0.8.x.

## What it shows

- **Overview:** the store, node counts by type, and for the logfile store bytes (live and garbage),
  pending writes, the cache and the files of its directory.
- **Nodes:** a paged list of all nodes or one type, with a search by id and a pending filter.
- **Node detail:** parent and children (marked when missing or wrong), the record, and the value as
  a tree that loads long parts on demand; Copy JSON.
- **Live updates:** the panel follows changes of the store; Pause and Refresh. Views are hash routes
  (`#/nodes?type=Thing`, `#/node/<id>`).

## Read-only

- The panel never opens the store's files (a second open would truncate the live store); the files
  table lists names and sizes only.
- It never flushes, loads, evicts, persists or compacts. Logfile values come from
  `inspect().value(id)`; `inspect()` is experimental and can change in any release.
- Other datastores (SQLite, custom) get a generic view through the `DataStore` interface: no
  records or bytes, and the list of all nodes is grouped by type.

## Things to know

- **Develop only:** nothing of this package or DevTools is loaded in build or serve.
- **One-time code:** DevTools asks a browser for a code that develop prints with a link. Leave it
  on (node data can hold secrets); `clientAuth: false` in `DevTools()` turns it off.
- **localhost only:** DevTools' WebSocket listens on a port from 9777 to 9877.
- **Pre-1.0 DevTools:** the peer is `@vitejs/devtools` `~0.8.3`; update both together.

## Saved stores: the CLI

```bash
npx little-gatsby-devtools stats .                # the site in the current directory
npx little-gatsby-devtools serve ./staging/.cache
```

`<input>` is a site, its `.cache`, the logfile store directory or a store file. An archive (`.tar`,
`.tgz`, `.zip`) exits 2 with a hint to unpack it first:

```bash
mkdir staging && tar xzf staging-cache.tgz -C staging
little-gatsby-devtools serve staging

unzip cache-artifact.zip -d artifact   # a GitHub Actions artifact
little-gatsby-devtools stats artifact
```

- **Read-only:** the store is opened with `new LogFileDataStore({ dir, readonly: true })`, and the
  CLI writes nothing.
- **The persisted state:** the tools show what the last persist left; bytes a segment holds
  past it are reported, not read.
- **Logfile stores only:** a SQLite store exits 2. little-gatsby is loaded from next to the CLI,
  else from the site's or the current directory's installation (also when installed as `gatsby`);
  `--core <dir>` loads the version that wrote the store. Without a little-gatsby next to the CLI,
  the one found from the input (or a folder above it) runs: for an input you don't trust, pass
  `--core`.

| Command            | Prints                                                    |
| ------------------ | --------------------------------------------------------- |
| `serve <input>`    | the panel in a browser, until Ctrl+C ([below](#serve))    |
| `stats <input>`    | where the store comes from, its counts, bytes and files   |
| `types <input>`    | the node types with their counts                          |
| `nodes <input>`    | node rows, paged (`--all`: every row as NDJSON)           |
| `get <input> <id>` | a node's metadata and its value as JSON (`--path a.b[0]`) |
| `export <input>`   | every node as NDJSON on stdout, in insertion order        |

```bash
little-gatsby-devtools get .cache 'SitePage /about/' --path pageContext
little-gatsby-devtools export .cache --type MarkdownRemark | jq 'select(.frontmatter.title == "Hello")'
```

`--path` takes `a.b[0]`, `a["key"]` or a JSON array (`["a", 0]`). A `Map` prints as a JSON object
but is walked by entry: `m[n][0]` is the key of its entry `n`, `m[n][1]` its value. A node whose
record cannot be read fails `get`, and `export` writes it as a stub with `"$error"` and exits 1.

`little-gatsby-devtools <command> --help` lists the flags; `--json` prints machine output. Exit
codes: `0` ok, `1` a problem found (a missing id or path, a node that cannot be read), `2` the input
could not be opened (also an archive), `64` a usage error.

### serve

The panel of develop over the saved store, with an "offline" badge and no live updates, on
`localhost:9871` (`--port`). It asks for the one-time code; the browser it opens gets the code in
its URL. devframe keeps trusted browsers in `~/.lg-datastore` and registers the running server in
`~/.devframe/instances`.
