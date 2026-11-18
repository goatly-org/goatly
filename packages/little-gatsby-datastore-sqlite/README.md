# little-gatsby-datastore-sqlite

A disk-backed, lazy node datastore for [little-gatsby](../little-gatsby). It is meant for sites with
100k+ pages, where keeping every node in memory (the default) gets expensive.

```ts
// gatsby-config.ts
import { sqliteDataStore } from "little-gatsby-datastore-sqlite"

export default {
  datastore: sqliteDataStore(),
}
```

- Nodes live in a SQLite database at `.cache/data/nodes.sqlite`. It uses the runtime's built-in SQLite (`node:sqlite` on
  Node.js ≥ 22.18, `bun:sqlite` on Bun), so there are no native dependencies.
- Only recently used nodes stay deserialized in memory (an LRU of `cacheSize` nodes, default 10,000,
  and 2,000 in query workers, which read most nodes once per page).
  A small type index keeps `countNodes()`, `getTypes()` and node ids per type cheap.
- Query workers open the same database read-only instead of loading a copy of all nodes. The build
  starts query workers based on the available memory, so large sites keep their parallelism.
- little-gatsby's query engine works on node ids with this store. Indexes, filter/sort values and list
  results hold ids or small projections, paginated connections load only the returned page, and
  long lists are resolved node by node.

- An in-memory index of every node's type, parent, `contentDigest` and counter answers the
  questions builds ask most without deserializing nodes: unchanged nodes and pages are only touched
  on warm builds, stale nodes are found through the parent index, and the node counter is restored
  from the index.

Options: `file` (database path), `cacheSize` (deserialized nodes per thread), `sqliteCacheMb` (SQLite
page cache per connection, default 64).

At 200k posts (400k nodes) the benchmark site builds with 3.5 GB peak memory instead of 9.6 GB with
the memory store, and faster (see "Large sites" in the main README).

See also [`little-gatsby-datastore-logfile`](../little-gatsby-datastore-logfile) (nodes in an
append-only file read through the page cache: faster builds, less memory, no native dependency),
[`little-gatsby-datastore-lmdb`](../little-gatsby-datastore-lmdb) (the same approach on LMDB, with a
native dependency) and [`little-gatsby-datastore-shared-memory`](../little-gatsby-datastore-shared-memory)
(nodes in RAM, shared by all threads), compared in the
[root README](../../README.md#large-sites-100k-pages).

## Things to know

- **Nodes are immutable.** Writes are buffered and serialized in batches of 1,000. After that, reads
  return the stored node, so mutating a node object without an action (`createNode`,
  `createNodeField`, …) is not kept. Gatsby's LMDB store behaves the same way, and Gatsby documents
  nodes as immutable. The memory store keeps such mutations, because it holds the objects themselves.
- **`getNode()` returns a new object** once the node has left the LRU. Do not compare nodes by identity.
- **Values must survive `v8.serialize`.** Class instances lose their prototype, and some values
  (e.g. `URL`) can't be stored. Plain JSON-like data, `Date`, `Map`, `Set` and typed arrays are fine.
- **CPU for memory.** A query that touches every node of a type deserializes those nodes, so builds
  that read every node (e.g. `createPages` listing 100k posts and their `distinct` tags) take
  longer than with the memory store. Page queries that read a few nodes each are about as fast.
- In query workers, plugins that call `getNodes()` / `getNodesByType()` get arrays that load nodes
  when an element is read, in chunks and without filling the cache. Plugins often keep such a list
  without reading most of it (gatsby-transformer-remark keeps every File node). Reading an element
  goes through a proxy, which makes scans of such a list several times slower than scans of a plain
  array. The main thread, where nodes are created and deleted, gets plain arrays.
- The database is a cache. It is rebuilt when little-gatsby's cache is invalidated, when the schema
  version changes, and when it was written by the other runtime (Node.js and Bun serialize values
  differently). Nodes of a run that did not finish (a crash, Ctrl+C while sourcing) are not
  restored: the next run starts empty instead of trusting a half-written state.
