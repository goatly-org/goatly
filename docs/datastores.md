# Choosing a node datastore

goatly keeps nodes in a pluggable datastore: the **logfile store** (the default,
`logFileDataStore()` from `gatsby/node`) or the
[SQLite store](../packages/goatly-datastore-sqlite) (`sqliteDataStore()`), set with the
`datastore` option ([Configuration](#configuration)). The default fits most sites; this page compares
them.

## How the stores differ

|                   | logfile (default)                                         | [SQLite](../packages/goatly-datastore-sqlite)                 |
| ----------------- | --------------------------------------------------------- | ------------------------------------------------------------- |
| Nodes live in     | append-only segment files, read through the OS page cache | a SQLite file                                                 |
| Query workers     | load the index, read the same files                       | read the same file                                            |
| Warm build start  | reads the index                                           | reads the index columns of every row (321 MB with 100k posts) |
| Heap per thread   | an index of about 0.3 KB per node                         | an index of about 0.3 KB per node                             |
| Native dependency | none required (msgpackr's prebuilt decoder is optional)   | – (built-in SQLite)                                           |

In builds of 100,000 posts ([Large sites](benchmarks.md#large-sites-100k-pages)), the logfile store
had the lowest peak memory in every build and the fastest warm builds. SQLite peaked at 21–38% more
PSS, and its warm builds were 15% slower and its builds with one post edited 23% slower. Cold builds
took the same time with both.

## Store operations

The store operations themselves, with the 300,009 nodes of the benchmark site at 100k posts (Node 22.23,
`node datastores.mjs` in `examples/benchmark`; the median of three runs: single runs of the same
operation varied by up to 70%, so differences under about a third are within noise):

|                                  | logfile |  SQLite |
| -------------------------------- | ------: | ------: |
| Write all nodes + persist        |   4.3 s |   5.1 s |
| Load (warm build start)          |  0.66 s |   1.6 s |
| 100k random `getNode`            |   1.0 s |   2.3 s |
| Scan 100k `MarkdownRemark` nodes |  0.99 s |   1.4 s |
| 3 query workers loaded           |   1.1 s |   2.5 s |
| Heap after load                  | 0.10 GB | 0.08 GB |
| Memory added by 3 workers (RSS)  | 0.50 GB |  1.6 GB |

Both stores encode nodes with the same msgpackr codec with shared record structures, which decodes 2–4× faster than `v8.deserialize` and does not depend on
the runtime. (The cache does: goatly's cache key includes the runtime and its major
version, so a build on Bun after Node.js, or on another Node.js major version, deletes the node
store and the plugin cache.) logfile keeps recently used nodes decoded in a two-generation cache,
SQLite in an LRU cache.

## In Docker builds

The logfile store writes new segment files and index logs per build, so a build's image layer or
file-level sync carries about what changed. The [SQLite datastore](../packages/goatly-datastore-sqlite) keeps its nodes in one database file
that changes on every build (591 MB per layer with 100k posts): use the default logfile store when
`.cache` travels as layers or is synced. More in
[Incremental builds in Docker](docker.md).

## Configuration

Nodes live in a pluggable datastore. The default, the **logfile store**, appends them to a file in
`.cache/data/logfile` and reads them back on demand, so they sit in the operating system's page
cache instead of the build's memory. No required native dependency (msgpackr uses its optional
prebuilt decoder when it is installed), Node.js and Bun.

```ts
// gatsby-config.ts
import { logFileDataStore } from "gatsby/node"
import { sqliteDataStore } from "@goatly/datastore-sqlite"

export default {
  datastore: logFileDataStore({ cacheSize: 20_000 }), // the default, with options
  // datastore: sqliteDataStore(), // the runtime's built-in SQLite
}
```

The [SQLite store](../packages/goatly-datastore-sqlite) or a custom store can be set instead.
How the logfile store works: [Architecture: the logfile datastore](architecture-logfile-datastore.md).

Options: `dir` (directory of the segment and index files, default `<cacheDir>/data/logfile`),
`cacheSize` (decoded nodes per thread).

`new LogFileDataStore({ dir, readonly: true })` opens a store without changing its files, and writes
throw (experimental); [`@goatly/devtools`](../packages/goatly-devtools) uses it.

### Node values

**Every store gives a node the same values.** The logfile and SQLite stores take a
node's values when it is set (`createNode`, `createNodeField`, …), with the same msgpackr codec
(structured clone), whether the node is read in the main thread or a query worker, before or after
it was written:

- **Nodes are immutable.** Changing a node object after it was set is not kept, in any store. Don't
  change an object that `getNode()` returns either: depending on the store and its cache, the change
  is kept, kept for a while or lost. Gatsby documents nodes as immutable too.
- **Values**: plain data, `Date`, `Map`, `Set`, `RegExp`, `Error`, `BigInt`, typed arrays and
  `Buffer`s (decoded as copies) are kept. Class instances lose their prototype, and `-0` and holes
  in sparse arrays come back as `0` and `undefined`. A class instance with a `toJSON()` method is
  stored as what that method returns, e.g. a `URL` as its `href` (a plain object keeps its fields);
  Gatsby's LMDB store encodes nodes with msgpackr too. Functions, symbols and cyclic references
  don't reach the store: `createNode` and `createNodeField` drop them, like Gatsby. A value that
  contains one is rebuilt as plain data first: objects other than arrays, `Date`, `RegExp` and
  `Buffer` become plain objects of their own fields (a `Map`, `Set` or `URL` becomes `{}`, a typed
  array an object of its elements), and repeated references are dropped.

### Things to know

Things to know about the logfile store. All but the last apply to the SQLite store too
(it starts empty after a run that did not persist):

- **`getNode()` returns a new object** once the node has left the cache. Do not compare nodes by
  identity.
- **CPU for memory.** A query that touches every node of a type decodes those nodes, so queries that
  read every node (e.g. `createPages` listing every post) take longer than queries that read a few
  nodes each.
- In query workers, plugins that call `getNodes()` / `getNodesByType()` get arrays that load nodes
  when an element is read, in chunks and without filling the cache: plugins can keep such a list
  without reading most of it (gatsby-transformer-remark keeps every File node). The main thread,
  where nodes are created and deleted, gets plain arrays.
- The files are a cache. Only `persist()` changes the persisted state: a run that did not persist (a
  crash, Ctrl+C while sourcing) leaves the nodes of the last one that did. The cache is rebuilt when
  goatly's cache is invalidated and when the format version changes.

When a store restores no nodes (before its first `persist()`, and with the SQLite store
after a run that did not persist), the plugin caches (`cache`, `getCache`) are deleted as well: they
may describe nodes that are gone, e.g. a source plugin's sync token. Plugins then transform their
nodes again too. A run's plugin cache writes become permanent when the nodes are next persisted
(also with a store without `persist()`, at the same points); what a run wrote after it last
persisted its nodes (a failed build, a crash, develop stopped during a refresh) is reverted at the
next start, so the plugin caches match the nodes that are restored. A datastore without `load()`
(e.g. a custom in-memory store) starts empty on every run while the plugin caches are kept, so
source plugins that keep a sync token in their cache can miss content. goatly warns when such
a run finds the plugin caches of an earlier run. Use a store that restores its nodes or run
`gatsby clean` before each run.

## More

- [Architecture: the logfile datastore](architecture-logfile-datastore.md): how the default store
  works.
- [Experiments: datastore engines](experiments-datastores.md): LMDB (removed) and the engines that
  were measured and not packaged.
