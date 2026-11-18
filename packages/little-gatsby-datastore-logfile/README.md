# little-gatsby-datastore-logfile

A log-structured node datastore for [little-gatsby](../little-gatsby): nodes are appended to a file
and read back with positional reads, so they live in the operating system's page cache instead of
the build's memory. No native dependencies, Node.js and Bun.

```ts
// gatsby-config.ts
import { logFileDataStore } from "little-gatsby-datastore-logfile"

export default {
  datastore: logFileDataStore(),
}
```

- Nodes are encoded with [msgpackr](https://github.com/kriszyp/msgpackr) and shared record
  structures (2–4× faster to decode than `v8.deserialize`) and appended to
  `.cache/data/logfile/data-*` in batches of 1,000, with one write per batch.
- A read is one positional read (`pread`, about 1 µs from the page cache) of the node's record,
  decoded on demand. The page cache is shared by all threads and processes, is not part of the
  build's memory, and the kernel drops it when memory is needed. Recently used nodes stay decoded
  (a cache of `cacheSize` nodes, default 10,000; 2,000 in query workers).
- Every thread keeps a compact index: node id → record position and type (one number per node),
  parent ids, and the ids of each type in insertion order. The writing thread also keeps content
  digests, so warm builds find unchanged nodes without reading them.
- `persist()` writes no node data, the records are on disk already: it appends the index entries
  that changed since the last persist to an index log (a few KB when a few nodes changed), and
  rewrites the index snapshot only when the log gets long. Query workers load the index and read the
  same data file, so they start in a fraction of a second.
- No large `SharedArrayBuffer`s: on Bun, those make every thread collect garbage much later (see
  the shared-memory store), this store is not affected.
- The format does not depend on the runtime, so a cache written by Node.js is restored by Bun and
  vice versa.

Options: `dir` (directory of the data and index files, default `<cacheDir>/data/logfile`),
`cacheSize` (decoded nodes per thread).

See the [root README](../../README.md#large-sites-100k-pages) for build numbers next to the other
datastores.

## Things to know

- **Nodes are immutable.** Writes are buffered and encoded in batches of 1,000. After that, reads
  return the stored node, so mutating a node object without an action (`createNode`,
  `createNodeField`, …) is not kept. Gatsby's LMDB store and the other little-gatsby stores behave
  the same way, and Gatsby documents nodes as immutable.
- **`getNode()` returns a new object** once the node has left the cache. Do not compare nodes by
  identity.
- **Values are stored like `v8.serialize` stores them** (msgpackr's structured clone extension):
  plain data, `Date`, `Map`, `Set`, `RegExp`, `Error`, `BigInt`, typed arrays, `Buffer`s (decoded as
  copies) and cyclic references are kept. Class instances lose their prototype, functions can't be
  stored, and `-0` and holes in sparse arrays come back as `0` and `undefined`.
- **CPU for memory.** A query that touches every node of a type reads and decodes those nodes
  (scans read the file in 256 KB windows), so builds that read every node take longer than with
  the memory store. Page queries that read a few nodes each are about as fast.
- An updated node gets a new record; the old one stays in the file until it is compacted. When
  superseded records take more than 64 MB and a quarter of the file, `persist()` copies the live
  records into a new data file.
- The files are a cache. Only `persist()` (at the end of a build, when develop is idle) changes the
  persisted state: a run that did not persist leaves the nodes of the last one that did, and the
  records it appended are dropped when the store is loaded again, like an index log entry that was
  not completely written. The cache is rebuilt when little-gatsby's cache is invalidated and when
  the format version changes.
