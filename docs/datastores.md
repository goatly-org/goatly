# Choosing a node datastore

goatly keeps nodes in a datastore that you can choose:

- The **logfile store**, `logFileDataStore()`, is the default. It appends nodes to files and reads
  them through the operating system's page cache.
- The **SQLite store**, `sqliteDataStore()` from
  [`@goatly/datastore-sqlite`](../packages/goatly-datastore-sqlite), keeps them in one database
  file.

**The default fits most sites.** It has the lowest peak memory and the fastest warm builds, and is
the better choice when `.cache` travels between machines.

- [Configuration](#configuration)
- [Comparison](#comparison)
- [Node values](#node-values)
- [What plugins may notice](#what-plugins-may-notice)
- [When data becomes permanent](#when-data-becomes-permanent)

## Configuration

```ts
// gatsby-config.ts
import { logFileDataStore } from "gatsby/node"
import { sqliteDataStore } from "@goatly/datastore-sqlite"

export default {
  datastore: logFileDataStore({ cacheSize: 20_000 }), // the default, with options
  // datastore: sqliteDataStore(), // the runtime's built-in SQLite
}
```

Options of the logfile store:

| Option      | Default                   | What it sets                                  |
| ----------- | ------------------------- | --------------------------------------------- |
| `dir`       | `<cacheDir>/data/logfile` | The directory of the segment and index files. |
| `cacheSize` | 10,000                    | How many decoded nodes each thread keeps.     |

`datastore` also takes a custom store. `new LogFileDataStore({ dir, readonly: true })` opens a store
without changing its files, and writes throw (experimental). [`@goatly/devtools`](devtools.md) uses
it.

## Comparison

|                       | logfile (default)                                         | SQLite                                                        |
| --------------------- | --------------------------------------------------------- | ------------------------------------------------------------- |
| Nodes live in         | append-only segment files, read through the OS page cache | a SQLite file                                                 |
| Query workers         | load the index, read the same files                       | read the same file                                            |
| Start of a warm build | reads the index                                           | reads the index columns of every row (321 MB with 100k posts) |
| Heap per thread       | an index of about 0.3 KB per node                         | an index of about 0.3 KB per node                             |
| Decoded nodes         | a two-generation cache of recently used nodes             | an LRU cache                                                  |
| Native dependency     | none required (msgpackr's prebuilt decoder is optional)   | none (built-in SQLite)                                        |

### Builds

With 100,000 posts ([Large sites](benchmarks.md#large-sites-100k-pages)), cold builds took the same
time with both. SQLite peaked at 21–38% more memory (PSS). Its warm builds were 15% slower, and its
builds with one post edited 23% slower.

### Store operations

The operations themselves, with the 300,009 nodes of the benchmark site at 100k posts:

|                                  | logfile |  SQLite |
| -------------------------------- | ------: | ------: |
| Write all nodes + persist        |   4.3 s |   5.1 s |
| Load (start of a warm build)     |  0.66 s |   1.6 s |
| 100k random `getNode`            |   1.0 s |   2.3 s |
| Scan 100k `MarkdownRemark` nodes |  0.99 s |   1.4 s |
| 3 query workers loaded           |   1.1 s |   2.5 s |
| Heap after load                  | 0.10 GB | 0.08 GB |
| Memory added by 3 workers (RSS)  | 0.50 GB |  1.6 GB |

(Node 22.23, `node datastores.mjs` in `examples/benchmark`, the median of three runs. Single runs
varied by up to 70%, so differences under about a third are within noise.)

### Docker builds

The logfile store writes new files per build, so an image layer or a file-level sync carries about
what changed. The SQLite store has one database file that changes on every build (591 MB per layer
with 100k posts). See [Incremental builds in Docker](docker.md).

## Node values

Both stores encode nodes in the same way, with msgpackr and shared record structures. That decodes
2–4× faster than `v8.deserialize`. So a node has the same values in every store, whether it is read
in the main thread or a query worker, and before or after it was written.

**Nodes are immutable.** A store takes a node's values when it is set (`createNode`,
`createNodeField`, and others). Changes to the object afterwards are not kept. Don't change an
object that `getNode()` returns either: depending on the store and its cache, the change is kept,
kept for a while, or lost. Gatsby documents nodes as immutable, too.

| Value                                                                                 | What is stored                                                                          |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Plain data, `Date`, `Map`, `Set`, `RegExp`, `Error`, `BigInt`, typed arrays, `Buffer` | The value. Typed arrays and `Buffer`s are decoded as copies.                            |
| Class instances                                                                       | Their fields, without the prototype.                                                    |
| Class instances with `toJSON()`                                                       | What the method returns, e.g. the `href` of a `URL`. (A plain object keeps its fields.) |
| `-0`, holes in sparse arrays                                                          | `0`, `undefined`                                                                        |
| Functions, symbols, cyclic references                                                 | Nothing. `createNode` and `createNodeField` drop them, like Gatsby.                     |

A value that contains a function, a symbol, or a cyclic reference is rebuilt as plain data first.
Objects other than arrays, `Date`, `RegExp`, and `Buffer` become plain objects of their own fields
(a `Map`, `Set`, or `URL` becomes `{}`, a typed array an object of its elements), and repeated
references are dropped.

## What plugins may notice

- **`getNode()` returns a new object** once the node has left the cache. Don't compare nodes by
  identity.
- **Reading every node takes CPU time.** A query that touches every node of a type decodes those
  nodes, so `createPages` listing every post takes longer than queries that read a few nodes each.
- **`getNodes()` and `getNodesByType()` in query workers** return arrays that load a node when an
  element is read, in chunks and without filling the cache. Plugins can keep such a list without
  reading most of it. (gatsby-transformer-remark keeps every File node.) The main thread, where
  nodes are created and deleted, gets plain arrays.

## When data becomes permanent

The files of the store are a cache. Only `persist()` changes the persisted state. It runs before
query workers start, at the end of a build, and when develop stops.

- **A run that did not persist**, e.g. after a crash or Ctrl+C while sourcing, leaves the nodes of
  the last run that did. (The SQLite store starts empty after such a run.)
- **The plugin caches follow the nodes.** What a run writes with `cache` and `getCache` becomes
  permanent when the nodes are next persisted. What it wrote afterwards is reverted at the next
  start.
- **When a store restores no nodes**, the plugin caches are deleted as well, because they may
  describe nodes that are gone, e.g. with a source plugin's sync token. Plugins then transform their
  nodes again.
- **The store is rebuilt** when goatly's cache is invalidated and when the format version changes.
  The cache key includes the runtime and its major version, so a build on Bun after Node.js, or on
  another major version of Node.js, starts over.

**Custom stores without `load()`**, e.g. an in-memory store, start empty on every run, while the
plugin caches are kept. Source plugins that keep a sync token in their cache can then miss content.
goatly warns when such a run finds the plugin caches of an earlier run. Use a store that restores
its nodes, or run `gatsby clean` before each run.

## More

- [The logfile datastore](architecture-logfile-datastore.md): how the default store works.
- [Datastore engines](experiments-datastores.md): LMDB (removed) and other engines that were
  measured and not packaged.
