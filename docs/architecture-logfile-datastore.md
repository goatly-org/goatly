# Architecture: the logfile datastore

`logFileDataStore()` in `goatly/node` is the default node datastore. It appends nodes to segment
files in `.cache/data/logfile` and reads them back on demand. So nodes sit in the operating system's
page cache instead of the build's memory: all threads and processes share it, and the kernel drops
it when memory is needed.

How to choose and configure a store is in [Choosing a node datastore](datastores.md).

- [Overview](#overview)
- [Writing](#writing)
- [Reading](#reading)
- [The index](#the-index)
- [Persisting](#persisting)
- [Compaction](#compaction)

## Overview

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

## Writing

Nodes are encoded when they are set, with [msgpackr](https://github.com/kriszyp/msgpackr) and shared
record structures (2–4× faster to decode than `v8.deserialize`). They are appended in batches of
1,000, with one write per batch.

Records go to segment files (`segment-*`, at most 64 MB each). A run appends only to segments that
it creates, so the files of earlier runs are only read. See [The `.cache`
layout](architecture-cache-layout.md).

The format does not depend on the runtime. goatly's cache key does: a build on Bun after Node.js, or
on another major version of Node.js, deletes the node store and starts over.

## Reading

A read is one positional read (`pread`) of 8 KB, which holds most records. Larger records take a
second read. A `pread` of 2–4 KB from the page cache takes about 1 µs.

The record is then decoded. Recently used nodes stay decoded, in a cache of `cacheSize` nodes per
thread (default: 10,000, in query workers 2,000).

## The index

Every thread keeps a compact index, about 0.3 KB per node: the position and type of each record,
parent ids, and the ids of each type in insertion order. The writing thread also keeps content
digests, so warm builds find unchanged nodes without reading them.

## Persisting

`persist()` runs before query workers start, at the end of a build, and when develop stops. It
writes little:

- the last batch of nodes (fewer than 1,000), as the other records are on disk already
- the index entries that changed, to a new `index-log-*` file (under 0.5 MB with one node changed
  out of 300k)
- the index snapshot, only when the log gets long or after a compaction

Query workers load the index and read the same files, so they start in a fraction of a second.

## Compaction

An updated node gets a new record, and the old one becomes garbage. Compaction copies the live
records of segments that are more than half garbage into the current one, and deletes those
segments. When there are more than 64 segments, it merges the smallest. It copies at most 128 MB per
build.
