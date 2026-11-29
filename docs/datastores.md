# Choosing a node datastore

little-gatsby keeps nodes in a pluggable datastore: the **logfile store** (the default,
`logFileDataStore()` from `gatsby/node`) or the
[SQLite store](../packages/little-gatsby-datastore-sqlite) (`sqliteDataStore()`), set with the
`datastore` option ([Node datastore](../README.md#node-datastore)). The default fits most sites; this
page compares them.

## How the stores differ

|                   | logfile (default)                                       | [SQLite](../packages/little-gatsby-datastore-sqlite)          |
| ----------------- | ------------------------------------------------------- | ------------------------------------------------------------- |
| Nodes live in     | an append-only file, read through the OS page cache     | a SQLite file                                                 |
| Query workers     | load the index, read the same file                      | read the same file                                            |
| Warm build start  | reads the index                                         | reads the index columns of every row (321 MB with 100k posts) |
| Heap per thread   | an index of about 0.3 KB per node                       | an index of about 0.3 KB per node                             |
| Native dependency | none required (msgpackr's prebuilt decoder is optional) | – (built-in SQLite)                                           |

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
the runtime. (The cache does: little-gatsby's cache key includes the runtime and its major
version, so a build on Bun after Node.js, or on another Node.js major version, deletes the node
store and the plugin cache.) logfile keeps recently used nodes decoded in a two-generation cache,
SQLite in an LRU cache.

## In Docker builds

What an incremental build reads and rewrites of the node datastore, with the 305k nodes of a
100k-post build of the benchmark site and one changed node: the store is written once, then loaded
in a new process, one node is changed and the store is persisted. "Changed files" is the size of
the files that changed, which is what a new image layer (overlayfs copy-up) carries.

| Datastore         | On disk | Read at load | Written per incremental build | Changed files (layer diff) |
| ----------------- | ------: | -----------: | ----------------------------: | -------------------------: |
| logfile (default) |  510 MB |        25 MB |                        < 1 MB |                     485 MB |

With BuildKit cache mounts the logfile store loads only its 25 MB index. In the
[`"partitioned"` cache layout](../README.md#cachelayout-partitioned), only the logfile store writes
new files per build: the SQLite store keeps its nodes in one database file in either layout. More in
[Incremental builds in Docker](docker.md).

## More

- [Architecture: the logfile datastore](architecture-logfile-datastore.md): how the default store
  works.
- [Experiments: datastore engines](experiments-datastores.md): LMDB (removed) and the engines that
  were measured and not packaged.
