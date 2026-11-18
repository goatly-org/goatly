# little-gatsby-datastore-shared-memory

A node datastore for [little-gatsby](../little-gatsby) whose nodes the query workers share
without copying. Use it for large sites where every query worker loading its own copy of all nodes
(the default memory store) costs gigabytes and seconds, but you want no native dependencies and no
disk reads at query time.

```ts
// gatsby-config.ts
import { sharedMemoryDataStore } from "little-gatsby-datastore-shared-memory"

export default {
  datastore: sharedMemoryDataStore(),
}
```

- Nodes are encoded with [msgpackr](https://github.com/kriszyp/msgpackr) and shared record
  structures into `SharedArrayBuffer` segments. Decoding is 2–4× faster than `v8.deserialize`
  (which the memory and sqlite stores use), and the encoded nodes are about 15% smaller.
- Every thread decodes the nodes it reads on demand and keeps recently used ones decoded (a cache of
  `cacheSize` nodes, default 10,000; 2,000 in query workers). Type, parent and `contentDigest` are
  read from a record header without decoding the node.
- **Query workers attach to the main thread's memory.** A `SharedArrayBuffer` is shared, not copied,
  when it is handed to a worker, so a worker starts in a fraction of a second and holds only a
  small id index, whatever the number of nodes.
- Persisting appends only the bytes written since the last persist to
  `.cache/data/shared-memory/data-*` and rewrites a small index file. Warm builds read the file
  back with one sequential read and decode nothing up front.
- No native dependencies: Node.js ≥ 22.18 and Bun. The format does not depend on the runtime, so a
  cache written by Node.js is restored by Bun and vice versa. For large sites on Bun, see the note
  below.

Options: `dir` (directory of the persisted files, default `<cacheDir>/data/shared-memory`),
`cacheSize` (decoded nodes per thread).

## Which datastore?

|                                     | memory (default)          | shared-memory                       | [logfile](../little-gatsby-datastore-logfile) | [lmdb](../little-gatsby-datastore-lmdb) | [sqlite](../little-gatsby-datastore-sqlite) |
| ----------------------------------- | ------------------------- | ----------------------------------- | --------------------------------------------- | --------------------------------------- | ------------------------------------------- |
| Nodes live in                       | JS heap (objects)         | RAM, encoded (shared by threads)    | disk, read through the page cache             | disk, memory-mapped                     | disk                                        |
| Each query worker                   | loads a copy of all nodes | attaches to the main thread's nodes | reads the same file                           | maps the same file                      | opens the same file                         |
| Warm build start                    | decodes all nodes         | reads one file, decodes nothing     | reads a small index                           | reads a small index                     | reads a small index                         |
| Native dependency                   | –                         | –                                   | –                                             | `lmdb` (prebuilt binaries)              | – (built-in SQLite)                         |
| Memory bounded independent of nodes | no                        | no (~1.5 KB of RAM per node)        | yes (page cache)                              | yes (page cache)                        | yes (page cache)                            |

shared-memory has the fastest random reads and query worker start of the stores (three workers start
in 0.7 s and add 0.4 GB; memory store: 4.4 s and 2.4 GB). In builds of the benchmark site with 100k
posts on Node.js, though, the [logfile store](../little-gatsby-datastore-logfile) is as fast or
faster with less memory (cold: 205 s and 2.3 GB peak, shared-memory 207 s and 2.6 GB, memory store
190 s and 5.2 GB), so prefer logfile unless you have measured otherwise. See the
[root README](../../README.md#large-sites-100k-pages) for all numbers.

## Things to know

- **Bun: not for large sites.** JavaScriptCore counts the shared memory towards the heap size of
  every thread that uses it, and paces garbage collection by that size, so each thread collects much
  later than it would otherwise. With 100k posts on Bun the cold build peaked at 6.5 GB, more than
  the memory store (5.1 GB); use lmdb or sqlite there. Node.js is not affected, and on Bun the
  difference is small for smaller sites (about 0.1 GB with 20k posts).

- **Nodes are immutable.** Writes are buffered and encoded in batches of 1,000. After that, reads
  return the stored node, so mutating a node object without an action (`createNode`,
  `createNodeField`, …) is not kept. Gatsby's LMDB store and little-gatsby's sqlite store behave the
  same way, and Gatsby documents nodes as immutable. The memory store keeps such mutations, because
  it holds the objects themselves.
- **`getNode()` returns a new object** once the node has left the cache. Do not compare nodes by
  identity.
- **Values are stored like `v8.serialize` stores them** (msgpackr's structured clone extension):
  plain data, `Date`, `Map`, `Set`, `RegExp`, `Error`, `BigInt`, typed arrays and cyclic
  references are kept. Class instances lose their prototype, functions can't be stored, and `-0`
  and holes in sparse arrays come back as `0` and `undefined`.
- **CPU for memory.** A query that touches every node of a type decodes those nodes, so builds that
  read every node (e.g. `createPages` listing 100k posts) take longer than with the memory store.
  Page queries that read a few nodes each are about as fast.
- Plugins that call `getNodes()` / `getNodesByType()` still get complete arrays. That decodes all
  those nodes at once, as with any store.
- Updated and deleted nodes leave their old record behind until the store compacts: when superseded
  records take more than 64 MB and a quarter of the memory (at persist) or half of it (while
  writing), the live records are copied into new segments and the next persist writes a new file.
- The files are a cache: they are written only by `persist()` (at the end of a build, when develop is
  idle), so a run that did not finish leaves the files of the last finished one. They are rebuilt
  when little-gatsby's cache is invalidated and when the format version changes.
- Worker threads that were not started by the thread that persisted (e.g. by another process) read
  the persisted files into their own memory instead.
