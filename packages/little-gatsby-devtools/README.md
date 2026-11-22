# little-gatsby-devtools

A [Vite DevTools](https://github.com/vitejs/devtools) panel for `little-gatsby develop` that shows
the site's live node datastore: what the store holds, which node types and how many, each node's
record, parent, children and value. For the built-in logfile store it adds what the store does with
the data: bytes written and superseded, writes waiting in memory, record positions and the
decoded-node cache. It reads the store of the running dev server, read-only, and updates while
sourcing and refreshes change nodes.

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

Requirements: little-gatsby with the datastore API for Vite plugins (the version of this
repository), Node.js 22 (≥ 22.22.3), 24 (≥ 24.11.1) or newer, or Bun 1.4, and `@vitejs/devtools`
0.8.x.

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

- **It never opens the store's files.** Opening the logfile store a second time in the same process
  would truncate what the running store has written; reading the files would show the last persisted
  state, not the live one. The files table lists names and sizes only.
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
