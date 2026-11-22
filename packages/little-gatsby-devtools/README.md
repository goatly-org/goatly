# little-gatsby-devtools

A [Vite DevTools](https://github.com/vitejs/devtools) panel for `little-gatsby develop` that shows
the site's live node datastore: what the store holds, which node types and how many, each node's
record, parent, children and value. For the built-in logfile store it adds what the store does with
the data: bytes written and superseded, writes waiting in memory, record positions and the
decoded-node cache. It reads the store of the running dev server, read-only, and updates while
sourcing and refreshes change nodes.

For logfile stores saved on disk (a site's `.cache`, or an archive of a CI or staging build's cache)
the package also has a CLI: commands that print or export what the store holds, the same panel
served without develop, and an MCP server for coding agents. See
[Inspect a saved store](#inspect-a-saved-store-offline).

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

`DevTools()` is the host (the dock and the connection to the browser), `datastoreInspector()` adds
the "Datastore" dock to it. `builtinDevTools: { integrations: false, terminals: false }` leaves out
two built-in panels a data inspector does not need: the integrations (Vite, Rolldown, Vitest, Oxc),
whose docks offer to install the missing integration packages from the browser, and the terminals
panel, a shell in the browser.

## Installation

Requirements of the panel in develop: little-gatsby with the datastore API for Vite plugins (the
version of this repository), Node.js 22 (≥ 22.22.3), 24 (≥ 24.11.1) or newer, or Bun 1.4, and
`@vitejs/devtools` 0.8.x. (The CLI for saved stores needs no DevTools: see
[Requirements](#requirements).)

```bash
pnpm add -D little-gatsby-devtools @vitejs/devtools
```

Add the plugins to gatsby-config (above) and start develop. The dock appears at the edge of every
page (the Vite DevTools rail); the panel also opens in a tab of its own at `/__lg-datastore/`, and
DevTools itself at `/__devtools/`.

Options of `datastoreInspector()`: `pollInterval` (milliseconds between checks for changes of the
store, default 1000; `0`: no live updates, refresh by hand).

## What the panel shows

- **Overview.** The store (`logfile`, `sqlite`, …), the number of nodes, the highest node counter
  and the node types with their counts (each links to its nodes). For the logfile store: bytes
  written to the data file, live and superseded ("garbage", with its share: `persist()` compacts the
  file when it is over 64 MB and a quarter), nodes waiting to be written, nodes changed since the
  last persist, the index log, the shared record structures (of 8,160), the cache of decoded
  nodes and the files of the store's directory with their sizes.
- **Nodes.** A paged list (up to 500 rows per page) of all nodes or the nodes of a type, in
  insertion order (other datastores list all nodes grouped by type), with a search by id (an exact
  id comes first) and, for the logfile store, a filter for nodes that wait to be written. Each row
  has the node's type, parent, content digest and record position and size.
- **Node detail.** Type, owner, digests (the index's and the value's), the parent and the children
  (each marked when it does not exist or names another parent), the record (offset, size and header,
  or "pending") and the value as a tree. Long strings, large arrays and objects and deep values are
  cut and load on demand; `Date`, `Map`, `Set`, `BigInt`, binary data (hex), `NaN` and other values
  JSON can't hold are shown as what they are. Copy JSON copies the value as JSON (up to 5 MB); an
  object that appears again is written once and then as `"[Shared: <path>]"`, or as
  `"[Circular: <path>]"` inside itself.
- **Live updates.** The server checks the store about once a second (a change counter, no scan) and
  tells the panel when it changed; the panel then reloads what it shows, at most every 500 ms and
  only while it is visible. Pause stops that and counts the changes since; Refresh reloads by hand.
  Pages are hash routes (`#/nodes?type=Thing`, `#/node/<id>`), so views can be bookmarked.

## How it reads the store

The panel gets the store from little-gatsby's own Vite plugin (`api.getDataStore()`), the store
develop builds the site with, on every request. It does not import little-gatsby, so a site that
installs little-gatsby as `gatsby` and plugins that bring their own copy make no difference.

- **It never opens the store's files** (the panel in develop; the CLI below opens a store saved on
  disk, read-only, in a process of its own). Opening the logfile store a second time in the same
  process would truncate what the running store has written; reading the files would show the last
  persisted state, not the live one. The files table lists names and sizes only.
- **It does not change what the store does.** It does not flush pending writes, load or evict nodes,
  persist or compact. On the logfile store values come from `inspect().value(id)`, which returns a
  pending node as it is (it does not encode a working copy into the pending batch) and decodes a
  written one without keeping it in the cache. Other stores are read with
  `getNodesByIds([id], { cache: false })` (on SQLite it marks the node as used, so values are read
  only for the node that is opened). Lists come from the store's index (`getNodeIdsByType`). Methods
  that write a batch first (`getNodes`, `iterateNodes`, …) are not called.
- Records, bytes and pending writes come from the logfile store's `inspect()`, which reads the
  store's counters and one record header (20 bytes) through the store's open file. **`inspect()` is
  experimental**: it exists for this panel and can change in any release of little-gatsby.
- Every request is answered synchronously, so a response describes one state of the store, the one
  its change counter (`version`) names.

## Things to know

- **Develop only.** There is no panel in `gatsby build` or `gatsby serve`, and nothing of this
  package or DevTools is loaded there with the config above.
- **The files on disk describe the last persisted state.** Develop persists the store when it stops:
  until then the data file holds the records written so far and the index files the previous run's
  index. The panel shows the live state; the Overview says so next to the files table.
- **Ports.** little-gatsby runs Vite in middleware mode, so DevTools opens its WebSocket on a port
  of its own, the first free one from 9777 to 9877 (next to the site's port and Vite's HMR port).
  DevTools also offers server-sent events over the site's port (`/__devtools/__sse`, advertised in
  `__connection.json`) for clients that can't reach that port.
- **Authorization.** DevTools asks a browser for a one-time code before it connects: the code is
  printed in the terminal that runs develop, with a link to the site that fills it in (little-gatsby
  tells Vite the site's real URL, so the link names the site's port). If the panel does not connect
  with the link, type the code into the panel's form. Leave it on: node data can hold secrets (API
  tokens, unpublished content, personal data from a CMS), and DevTools' RPC reaches the dev server.
  `clientAuth: false` in `DevTools()` (or `VITE_DEVTOOLS_DISABLE_CLIENT_AUTH=true`) turns it off,
  e.g. for tests.
- **localhost only.** DevTools accepts WebSocket connections from loopback origins only; develop
  with `-H 0.0.0.0` for other devices is not supported (DevTools' `allowedOrigins` widens that at
  your own risk).
- **Other datastores get a generic view.** The SQLite store and custom stores show counts, types,
  nodes, parents, children and values through the `DataStore` interface, without records, bytes or
  pending writes. The `DataStore` interface has no order across types, so the list of all nodes is
  grouped by type (in each type's insertion order). Live updates follow the node count and node
  counter. Stores without `getNodeIdsByType` show the Overview only.
- **Pre-1.0 DevTools.** Vite DevTools and its kit change between minor versions. This package is
  built against `@vitejs/devtools` 0.8.3 and declares `~0.8.3` as its peer: install a matching
  0.8.x, and update both together.
- A little-gatsby without the datastore API for Vite plugins gets a warning and no dock; one whose
  logfile store has no `inspect()` gets the generic view.

## Inspect a saved store (offline)

`little-gatsby-devtools` is also a command for logfile stores saved on disk: what the last build
(or develop) persisted, on your machine, in a CI artifact or in a staging server's cache. It needs
no develop, no Vite and no DevTools.

```bash
npx little-gatsby-devtools stats .                # the site in the current directory
npx little-gatsby-devtools serve ./staging-cache.tgz
```

`<input>` is a site directory, its `.cache`, a logfile store directory (`.cache/data/logfile`, or
the `dir` of `logFileDataStore({ dir })`), the store's `index` or `data-*` file, or a `.tar`,
`.tar.gz`/`.tgz` or `.zip` archive of any of those. gatsby-config is not read; a store in a custom
place is opened by passing its directory.

- **Read-only.** Nothing is written to the input: the store is opened with
  `new LogFileDataStore({ dir, readonly: true })` (no truncated tails, no compaction, writes throw),
  and other files are opened for reading only. Archives are extracted to a private temporary
  directory (`lg-devtools-*` in the OS temp directory, removed on exit, also on Ctrl+C), and only
  the store's files: `index`, `index-log`, `data-*`, `little-gatsby-cache.json` and
  `nodes-generation`. Links, devices and paths that leave the directory are skipped, and extraction
  stops at `--max-extract-size` (default `8g`). Running several commands on one archive extracts it
  each time; `extract` does it once.
- **The persisted state.** The tools show the store as its last persist left it, the state the next
  build would restore. A data file longer than the persisted length (a run that crashed or is still
  running) is reported, and those records are not read. "Build persisted" says whether
  `.cache/data/nodes-generation` exists, which a completed build writes.
- **Logfile stores only.** A SQLite node store (`nodes.sqlite` of
  `little-gatsby-datastore-sqlite`) is recognised and refused with exit 2: open it with any SQLite
  tool (`sqlite3 nodes.sqlite`). `caches.sqlite` is the plugin cache, not the node store.
- **Values are decoded by little-gatsby.** The CLI loads `little-gatsby/node` next to it (see
  [Requirements](#requirements)). A store of another format version is refused with the writer's
  version (from `.cache/little-gatsby-cache.json`): inspect it with that version of little-gatsby,
  `--core <dir>`.

### Commands

```
little-gatsby-devtools <command> <input> [flags]
```

| Command                   | What it prints                                                                                                                                                  |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `serve <input>`           | the Datastore panel in a browser, until Ctrl+C ([below](#the-panel-without-develop))                                                                            |
| `stats <input>`           | where the store comes from, its counts, bytes (persisted, live, garbage) and files                                                                              |
| `types <input>`           | the node types with their counts (`--sort name\|count`)                                                                                                         |
| `nodes <input>`           | node rows: id, type, parent, digest, record offset and size (`--type`, `--search`, `--offset`, `--limit` up to 500, `--all`)                                    |
| `search <input> <text>`   | nodes whose id contains the text, an exact id first (`nodes --search`)                                                                                          |
| `get <input> <id>`        | a node's index entry, record, parent and children, and its value as JSON (`--path a.b[0]`, `--max-bytes`, `--meta` for no value)                                |
| `find <input>`            | nodes whose values match: `--where <path>=<value>` (equals; JSON or a string), `--contains <path>~<text>` (case-insensitive), `--type`, `--limit`, `--max-scan` |
| `export <input>`          | the nodes as NDJSON, one node per line in insertion order (`--type`, `--out <file>`, `--force`, `--max-node-bytes`)                                             |
| `check <input>`           | the store's consistency ([below](#check))                                                                                                                       |
| `extract <archive> <dir>` | an archive's store files, once, into a new or empty (`--force`) directory                                                                                       |
| `mcp [<input>]`           | an MCP server on stdio ([below](#mcp-for-coding-agents))                                                                                                        |

```bash
little-gatsby-devtools stats ./staging-cache.tgz
little-gatsby-devtools get .cache 'SitePage /about/' --path pageContext
little-gatsby-devtools find . --type MarkdownRemark --contains 'frontmatter.title~hello'
little-gatsby-devtools export .cache --type MarkdownRemark > nodes.ndjson
little-gatsby-devtools check ./staging-cache.tgz --decode
```

- `--json` prints one JSON document on stdout (`nodes --all --json`: NDJSON rows), the shapes the
  panel's RPC returns (`stats` is its summary, with `source` saying where the store comes from).
  Errors become `{"error": {"code", "message"}}`. Without it, output is aligned text with no
  colours. Notes and errors go to stderr.
- `get --path` takes `a.b[0]`, `a["key with ."]` or a JSON array (`'["a", 0]'`); `Map`, `Set` and
  array items are indexed with `[n]`. Values are JSON as in the panel's Copy JSON: `Date` as an ISO
  string, `BigInt` as a string, a shared object once and then as `"[Shared: <path>]"`. Output is cut
  at `--max-bytes` (default 5 MB), with a note.
- `export --out` writes a new file (an existing one only with `--force`), never inside the input
  or the store's directory. A node with more than `--max-node-bytes` of JSON (default 5 MB) becomes
  a stub with `"$truncated"`, so every line parses.
- `find` reads node values one by one, in insertion order; `--type` and `--max-scan` keep it short.

Exit codes: `0` ok (`check` may report warnings); `1` a problem found (check errors, or warnings
with `--strict`; `get` of an id or path that does not exist; a `serve` port in use); `2` the input
could not be opened (not found, not a store, a SQLite store, another format version, a missing or
short data file, a bad or oversized archive, an `export --out` that is refused); `64` a usage error;
`130`/`143` interrupted (SIGINT/SIGTERM), after cleaning up.

### check

`check` reads the index and every record header, and with `--decode` every value:

- **Files:** the index format, the data file missing or shorter than the persisted length (errors);
  a torn index-log tail, records past the persisted length, leftover data or snapshot files, no
  `nodes-generation` (warnings).
- **Index and headers:** every record inside the persisted length (checked before any value is
  read), each header's type index and id, parent and digest lengths, no overlapping records, live
  bytes adding up, every parent present.
- **`--decode`:** every value decodes, and its `id`, `internal.type`, `contentDigest` and `parent`
  match the index; children exist and name the node as their parent (a warning); `internal.counter`
  at most the store's counter; `internal.owner` set (a warning).

It prints `ok` or the errors and warnings grouped by code with the first node ids
(`--max-issues`, default 100), and exits 1 on errors (with `--strict` also on warnings).

### The panel without develop

`little-gatsby-devtools serve <input>` serves the Datastore panel of develop over the saved store,
on a devframe server of its own: the same views, an "offline" badge and a note saying where the
store comes from, no live updates and no pending writes. It listens on `localhost:9871` (another
free port when that is taken; `--port` pins one) and on loopback hosts only (`--host 127.0.0.1` or
`::1`).

The one-time code of develop applies: a browser the command opens (`--open`, the default in a
terminal) is let in with the code in its URL; another browser shows the code form, and the code is
printed in the terminal when it asks. `--no-auth` turns it off; then any local process can read the
store's nodes. devframe keeps trusted browsers in `~/.lg-datastore/devframe/auth.json` and
registers the running server in `~/.devframe/instances/<pid>-<port>.json` (removed when it stops).
The server has no HTTP MCP route (it would bypass the code): `mcp` is the MCP server.

### MCP for coding agents

`little-gatsby-devtools mcp [<input>]` is an MCP server on stdio with read-only tools, for an agent
that debugs a site's data (why a page lacks a field, which plugin created a node, what changed
between two builds):

```bash
# a fixed store (e.g. a staging build's cache, extracted once)
claude mcp add lg-datastore -- npx little-gatsby-devtools mcp ./staging-cache
# no store: the agent opens one with lg-datastore_open
claude mcp add lg-datastore -- npx little-gatsby-devtools mcp
```

```json
{
  "mcpServers": {
    "lg-datastore": { "command": "npx", "args": ["little-gatsby-devtools", "mcp", ".cache"] }
  }
}
```

With Bun: `"command": "bunx", "args": ["--bun", "little-gatsby-devtools", "mcp", ".cache"]`.

| Tool                 | Input                                                                                                     | Result                                                                                                      |
| -------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `lg-datastore_open`  | `path` (relative to the server's working directory)                                                       | opens another store (the previous one stays open when it fails) and returns its stats                       |
| `lg-datastore_stats` | –                                                                                                         | the summary: source, counts, types, bytes, files (at most 50)                                               |
| `lg-datastore_types` | –                                                                                                         | the node types with their counts                                                                            |
| `lg-datastore_nodes` | `type`, `search`, `offset`, `limit` (1–200, default 50)                                                   | a page of node rows                                                                                         |
| `lg-datastore_node`  | `id`, `path` (an array), `maxBytes` (1 KB–1 MB, default 64 KB)                                            | the node's metadata and its value (or the part at `path`) as JSON; cut at `maxBytes` with `truncated: true` |
| `lg-datastore_find`  | `type`, `where: [{ path, equals?, contains? }]`, `limit` (1–100, default 20), `maxScan` (default 100,000) | matching ids; at most 10 s of reading, `complete: false` when it stopped early                              |
| `lg-datastore_check` | `decode`                                                                                                  | the check report, with at most 20 ids per issue                                                             |

Every tool is marked read-only (`readOnlyHint`), and results stay near 1 MB at most. `open` lets the
agent read any store-shaped path you can read (only store files are parsed); `--no-open-tool`
leaves it out and pins the server to `<input>`. stdout carries only JSON-RPC; diagnostics go to
stderr. The server stops when its stdin closes.

### Requirements

- **little-gatsby next to it**, of a version that reads the store's format and opens stores
  read-only (the version of this repository). The CLI imports `little-gatsby/node` from where it is
  installed: add it to the site (`pnpm add -D little-gatsby-devtools`, then
  `npx little-gatsby-devtools …` there). `--core <dir>` loads little-gatsby from another
  installation (a directory with `node_modules/little-gatsby` in it or above it, or little-gatsby's
  own directory), e.g. the version that wrote an older store. A little-gatsby without the read-only
  option is refused before it can touch the store.
- Node.js 22 (≥ 22.22.3), 24 (≥ 24.11.1) or newer, or Bun 1.4
  (`bunx --bun little-gatsby-devtools …`; `serve` uses server-sent events there).
- No `@vitejs/devtools` (the panel's client is part of the package); `devframe` and
  `@devframes/agentic` are dependencies, pinned to the versions `@vitejs/devtools` 0.8.3 uses.
- A store that is corrupt in ways `check` does not cover can still decode to wrong values in `get`;
  run `check --decode` when values look wrong.
