# little-gatsby-datastore-sqlite

A disk-backed, lazy node datastore for [little-gatsby](../little-gatsby) on the runtime's built-in
SQLite. Like the built-in logfile store (the default), it keeps nodes out of the build's memory and
reads them on demand, which matters for sites with 100k+ pages.

```ts
// gatsby-config.ts
import { sqliteDataStore } from "little-gatsby-datastore-sqlite"

export default {
  datastore: sqliteDataStore(),
}
```

- Nodes live in a SQLite database at `.cache/data/nodes.sqlite`. It uses the runtime's built-in SQLite (`node:sqlite` on
  Node.js ≥ 22.18, `bun:sqlite` on Bun), so there are no native dependencies.
- Nodes are encoded, when they are set, with the same msgpackr codec as little-gatsby's own stores
  and shared record structures (kept in the database). Only recently used nodes stay decoded in
  memory (an LRU of `cacheSize` nodes, default 10,000, and 2,000 in query workers, which read most
  nodes once per page).
  A small type index keeps `countNodes()`, `getTypes()` and node ids per type cheap.
- Query workers open the same database read-only instead of loading a copy of all nodes. The build
  starts query workers based on the available memory, so large sites keep their parallelism.
- little-gatsby's query engine works on node ids with this store. Indexes, filter/sort values and list
  results hold ids or small projections, paginated connections load only the returned page, and
  long lists are resolved node by node.

- An in-memory index of every node's type, parent and `contentDigest` (plus the highest node
  counter) answers the questions builds ask most without decoding nodes: unchanged nodes and
  pages are only touched on warm builds, stale nodes are found through the parent index, and the
  node counter is restored from the index.

Options: `file` (database path), `cacheSize` (decoded nodes per thread), `sqliteCacheMb` (SQLite
page cache per connection, default 64).

At 200k posts (about 600k nodes, in an earlier run with older code) the benchmark site built with
3.4 GB peak memory instead of 9.4 GB with the memory store, with a similar cold build (546 s vs
570 s) and a faster warm build (64 s vs 73 s, one run each). With 100k posts on Node its builds
took 8–13% less time than the memory store's on average (less in both rounds of each build, by
2–17%), with 1.4–2.1× less peak memory; the logfile store's builds took less time still: 3–5% for
cold and warm builds (within the spread between rounds) and 18% with one post edited (see "Large
sites" in the main README). On Bun, in the earlier run (one run each, older code), cold and warm
builds were 3–5% slower than the memory store's and the build with one post edited 42% slower.

The built-in logfile store does the same with nodes in an append-only file read through the page
cache, with builds as fast or faster (with 100k posts, 18% less time with one post edited) and no
database; [`little-gatsby-datastore-lmdb`](../little-gatsby-datastore-lmdb) is the same approach on
LMDB. The stores are compared in the [root README](../../README.md#large-sites-100k-pages).

## Things to know

- **Nodes are immutable.** A node's values are taken when it is set (`createNode`,
  `createNodeField`, …): changing the node object afterwards is not kept, in this store as in every
  other little-gatsby store. Don't change an object that `getNode()` returns either: the change may
  be kept while the node is cached and is lost after that. Gatsby documents nodes as immutable too.
- **`getNode()` returns a new object** once the node has left the LRU. Do not compare nodes by identity.
- **Values are encoded with the same msgpackr codec as in every little-gatsby store** (structured
  clone): plain data, `Date`, `Map`, `Set`, `RegExp`, `Error`, `BigInt`, typed arrays, `Buffer`s
  (decoded as copies) and cyclic references are kept. Class instances lose their prototype,
  functions are dropped (stored as `undefined`), and `-0` and holes in sparse arrays come back as
  `0` and `undefined`. A class instance with a `toJSON()` method is stored as what that method
  returns, e.g. a `URL` as its `href` (a plain object keeps its fields); Gatsby's LMDB store encodes
  nodes with msgpackr too.
- **CPU for memory.** A query that touches every node of a type decodes those nodes, so queries
  that read every node (e.g. `createPages` listing 100k posts and their `distinct` tags) take
  longer than with the memory store. Page queries that read a few nodes each are about as fast.
- In query workers, plugins that call `getNodes()` / `getNodesByType()` get arrays that load nodes
  when an element is read, in chunks and without filling the cache. Plugins can keep such a list
  without reading most of it (gatsby-transformer-remark keeps every File node). Reading an element
  goes through a proxy, which makes scans of such a list slower than scans of a plain array (every
  element read is a proxy trap). The main thread, where nodes are created and deleted, gets plain
  arrays.
- The database is a cache. It is rebuilt when little-gatsby's cache is invalidated (which includes a
  build on another runtime or Node.js major version) and when the schema version changes. Nodes of a
  run that did not finish (a crash, Ctrl+C while sourcing) are not restored: the next run starts
  empty instead of trusting a half-written state.
