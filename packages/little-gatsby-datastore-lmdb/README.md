# little-gatsby-datastore-lmdb

A disk-backed, lazy node datastore for [little-gatsby](../little-gatsby) on
[LMDB](https://github.com/kriszyp/lmdb-js), the store Gatsby itself uses. Like the built-in logfile
store (the default) and [`little-gatsby-datastore-sqlite`](../little-gatsby-datastore-sqlite), it
keeps nodes out of the build's memory and reads them on demand, which matters for sites with 100k+
pages. With 100k posts of the benchmark site on Node its builds were 1–8% slower than the logfile
store's on average (within the spread between rounds). Against the SQLite store its cold and warm
builds were within 3% on average (within the spread between rounds), and its build with one post
edited took 17% less time (less in both rounds: 30% and 3%); it loads and reads random nodes
1.7–3× faster than SQLite and writes 1.25–1.4× faster (see the
[root README](../../README.md#large-sites-100k-pages) for the numbers).

```ts
// gatsby-config.ts
import { lmdbDataStore } from "little-gatsby-datastore-lmdb"

export default {
  datastore: lmdbDataStore(),
}
```

- Nodes live in a memory-mapped LMDB database at `.cache/data/nodes.mdb`. Reads come from the OS
  page cache through the memory map: no SQL, only a copy into lmdb-js's reusable read buffer. Writes
  are batched into transactions of 1,000 nodes.
- Nodes are encoded by the store, when they are set, with the same msgpackr codec as
  little-gatsby's own stores and shared record structures (kept in the database). Decoding is 2–4×
  faster than `v8.deserialize`.
- Only recently used nodes stay decoded in memory (a cache of `cacheSize` nodes, default 10,000;
  2,000 in query workers). A small in-memory index of every node's type, parent and `contentDigest`
  (restored from an index table, without reading nodes) answers `countNodes()`, `getTypes()`, node
  ids per type and the "is this node unchanged?" questions of warm builds.
- **Query workers read the same database.** LMDB is shared by all threads and processes of a
  machine, so workers start without loading a copy of the nodes and their reads share one page
  cache. The build starts query workers based on the available memory, so large sites keep their
  parallelism.
- The database format does not depend on the runtime (msgpack). (little-gatsby's cache key does:
  a build on Bun after Node.js, or on another Node.js major version, rebuilds the cache.)

`lmdb` is a native module with prebuilt binaries for Linux (x64, arm64, arm), macOS (x64, arm64)
and Windows (x64, arm64), for Node.js 22 (≥ 22.22.3), 24 (≥ 24.11.1) or newer and Bun. Without a native dependency, the built-in
logfile store (the default) was about as fast in the 100k-post builds on Node (1–8% faster on
average, within the spread between rounds), with a lower peak PSS (its anonymous memory was within
5% of LMDB's);
[`little-gatsby-datastore-sqlite`](../little-gatsby-datastore-sqlite) is the other option.

`lmdb`'s install script only compiles it when no prebuilt binary matches. pnpm 11 and later fail
the install while that script is neither allowed nor denied: add `lmdb: false` to `allowBuilds` in
`pnpm-workspace.yaml` (see [little-gatsby's setup](../../README.md#drop-in-recommended)).

Options: `file` (database path), `cacheSize` (decoded nodes per thread).

## Things to know

- **Nodes are immutable.** A node's values are taken when it is set (`createNode`,
  `createNodeField`, …): changing the node object afterwards is not kept, in this store as in every
  other little-gatsby store. Don't change an object that `getNode()` returns either: the change may
  be kept while the node is cached and is lost after that. Gatsby documents nodes as immutable too.
- **`getNode()` returns a new object** once the node has left the cache. Do not compare nodes by
  identity.
- **Values are encoded with the same msgpackr codec as in every little-gatsby store** (structured
  clone): plain data, `Date`, `Map`, `Set`, `RegExp`, `Error`, `BigInt`, typed arrays, `Buffer`s
  (decoded as copies) and cyclic references are kept. Class instances lose their prototype,
  functions are dropped (stored as `undefined`), and `-0` and holes in sparse arrays come back as
  `0` and `undefined`. A class instance with a `toJSON()` method is stored as what that method
  returns, e.g. a `URL` as its `href` (a plain object keeps its fields); Gatsby's LMDB store encodes
  nodes with msgpackr too.
- **CPU for memory.** A query that touches every node of a type decodes those nodes, so queries that
  read every node (e.g. `createPages` listing 100k posts) take longer than queries
  that read a few nodes each.
- In query workers, plugins that call `getNodes()` / `getNodesByType()` get arrays that load nodes
  when an element is read, in chunks and without filling the cache. The main thread, where nodes are
  created and deleted, gets plain arrays, which load all those nodes at once.
- **Memory numbers include the page cache.** The database's pages are mapped into the process and
  count towards its RSS. The kernel can drop them at any time, so look at anonymous memory (heap) to
  see what the build itself needs.
- The database is a cache. It is rebuilt when little-gatsby's cache is invalidated and when the
  format version changes. Nodes of a run that did not finish (a crash, Ctrl+C while sourcing) are
  not restored: the next run starts empty instead of trusting a half-written state.
