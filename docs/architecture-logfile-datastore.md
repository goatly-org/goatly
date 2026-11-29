# Architecture: the logfile datastore

The default node datastore, `logFileDataStore()` in `little-gatsby/node`, appends nodes to segment
files in `.cache/data/logfile` and reads them back on demand, so they sit in the operating system's
page cache instead of the build's memory. How to choose and configure a store is in
[Node datastore](../README.md#node-datastore) and [Choosing a node datastore](datastores.md).

```mermaid
flowchart LR
  subgraph main [Main thread]
    CN["createNode / createNodeField"] --> ENC["msgpackr encode<br/>(shared record structures)"]
    ENC --> BUF["batch of 1,000 nodes"]
    IDX1["index (~0.3 KB per node)<br/>+ content digests"]
  end
  DATA[("segment files<br/>(segment-*, at most 64 MB)")]
  ILOG[("index-log-* files")]
  SNAP[("index snapshot")]
  BUF -- "one write per batch" --> DATA
  IDX1 -- "persist(): changed entries" --> ILOG
  ILOG -- "when the log gets long,<br/>or after a compaction" --> SNAP
  subgraph worker [Query worker]
    IDX2["index"] --> PREAD["pread of 8 KB"] --> DEC["decode on demand<br/>(cache of 2,000 nodes)"]
  end
  SNAP --> IDX2
  ILOG --> IDX2
  DATA -.->|OS page cache| PREAD
```

- Nodes are encoded with [msgpackr](https://github.com/kriszyp/msgpackr) and shared record
  structures when they are set (2–4× faster to decode than `v8.deserialize`) and appended in batches
  of 1,000, with one write per batch.
- A read is one positional read (`pread` of 8 KB, which holds most records; a 2–4 KB `pread` from
  the page cache takes about 1 µs) of the node's record, decoded on demand; larger records take a
  second read. The page cache is shared by all threads and processes, is not part of the build's
  memory, and the kernel drops it when memory is needed. Recently used nodes stay decoded (a cache
  of `cacheSize` nodes per thread, default 10,000; 2,000 in query workers).
- Every thread keeps a compact index, about 0.3 KB per node: record position and type, parent ids,
  and the ids of each type in insertion order. The writing thread also keeps content digests, so
  warm builds find unchanged nodes without reading them.
- Records go to segment files (`segment-*`, at most 64 MB each); a run appends only to segments it
  creates, so the files of earlier runs are only read (see [Architecture: the `.cache` layout](architecture-cache-layout.md)).
- `persist()` (before query workers start, at the end of a build, and when develop stops) writes
  little node data unless it compacts segments (below): the last buffered batch (fewer than 1,000
  nodes), the other records are on disk already. It writes the index entries that changed to a new
  `index-log-*` file (under 0.5 MB with one node changed out of 300k) and rewrites the index
  snapshot only when the log gets long or after a compaction. Query workers load the index and read
  the same files, so they start in a fraction of a second.
- An updated node gets a new record. Compaction copies the live records of segments that are more
  than half garbage into the current one and deletes them, and merges the smallest segments when
  there are more than 64, copying at most 128 MB per build.
- The format does not depend on the runtime. (little-gatsby's cache key does: a build on Bun after
  Node.js, or on another Node.js major version, deletes the node store and starts over.)
