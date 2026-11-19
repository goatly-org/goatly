# little-gatsby-datastore-lmdb

A disk-backed, lazy node datastore for [little-gatsby](../little-gatsby) on
[LMDB](https://github.com/kriszyp/lmdb-js), the store Gatsby itself uses. Like the built-in logfile
store (the default) and [`little-gatsby-datastore-sqlite`](../little-gatsby-datastore-sqlite), it
keeps nodes out of the build's memory and reads them on demand, which matters for sites with 100k+
pages. With 100k posts of the benchmark site its builds were 5–11% slower than the logfile store's
and 4–17% faster than the SQLite store's; writes, loads and random reads are 2–3× faster than
SQLite's (see the [root README](../../README.md#large-sites-100k-pages) for the numbers).

```ts
// gatsby-config.ts
import { lmdbDataStore } from "little-gatsby-datastore-lmdb"

export default {
  datastore: lmdbDataStore(),
}
```

- Nodes live in a memory-mapped LMDB database at `.cache/data/nodes.mdb`. Reads come straight from
  the OS page cache: no SQL, no copy into a statement buffer. Writes are batched into transactions of
  1,000 nodes.
- Nodes are encoded with msgpackr and shared record structures (lmdb-js keeps them in the
  database). Decoding is 2–4× faster than `v8.deserialize`, which the memory and sqlite stores use.
- Only recently used nodes stay decoded in memory (a cache of `cacheSize` nodes, default 10,000;
  2,000 in query workers). A small in-memory index of every node's type, parent and `contentDigest`
  (restored from an index table, without reading nodes) answers `countNodes()`, `getTypes()`, node
  ids per type and the "is this node unchanged?" questions of warm builds.
- **Query workers read the same database.** LMDB is shared by all threads and processes of a
  machine, so workers start without loading a copy of the nodes and their reads share one page
  cache. The build starts query workers based on the available memory, so large sites keep their
  parallelism.
- The database does not depend on the runtime (msgpack): a cache written by Node.js is restored by
  Bun and vice versa.

`lmdb` is a native module with prebuilt binaries for Linux (x64, arm64, arm), macOS (x64, arm64)
and Windows (x64, arm64), for Node.js ≥ 22.18 and Bun. Without a native dependency, the built-in
logfile store (the default) is as fast and needs less memory;
[`little-gatsby-datastore-sqlite`](../little-gatsby-datastore-sqlite) is the other option.

Options: `file` (database path), `cacheSize` (decoded nodes per thread).

## Things to know

- **Nodes are immutable.** Writes are buffered and encoded in batches of 1,000. After that, reads
  return the stored node, so mutating a node object without an action (`createNode`,
  `createNodeField`, …) is not kept. Gatsby's LMDB store behaves the same way, and Gatsby documents
  nodes as immutable. The memory store keeps such mutations, because it holds the objects themselves.
- **`getNode()` returns a new object** once the node has left the cache. Do not compare nodes by
  identity.
- **Values are stored like `v8.serialize` stores them** (msgpackr's structured clone extension):
  plain data, `Date`, `Map`, `Set`, `RegExp`, `Error`, `BigInt`, typed arrays and cyclic
  references are kept. Class instances lose their prototype, functions can't be stored, and `-0`
  and holes in sparse arrays come back as `0` and `undefined`.
- **CPU for memory.** A query that touches every node of a type decodes those nodes, so builds that
  read every node (e.g. `createPages` listing 100k posts) take longer than with the memory store.
  Page queries that read a few nodes each are about as fast.
- Plugins that call `getNodes()` / `getNodesByType()` still get complete arrays. That loads all those
  nodes at once, as with any store.
- **Memory numbers include the page cache.** The database's pages are mapped into the process and
  count towards its RSS. The kernel can drop them at any time, so look at anonymous memory (heap) to
  see what the build itself needs.
- The database is a cache. It is rebuilt when little-gatsby's cache is invalidated and when the
  format version changes. Nodes of a run that did not finish (a crash, Ctrl+C while sourcing) are
  not restored: the next run starts empty instead of trusting a half-written state.
