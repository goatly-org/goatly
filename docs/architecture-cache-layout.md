# Architecture: the partitioned cache layout

[`cacheLayout: "partitioned"`](../README.md#cachelayout-partitioned) (or `gatsby build --docker`)
lays `.cache` out for caches that travel between builds file by file: an incremental build writes
what changed into new files and rewrites only small manifests. Files of earlier builds are only
read, and deleted when they are merged or compacted. When to use it is in
[Incremental builds in Docker](../README.md#incremental-builds-in-docker-buildx).

```mermaid
flowchart TD
  subgraph ds [".cache/data/logfile"]
    SEG1["segment-* of earlier runs<br/>(read only)"]
    SEGN["segment-* of this run<br/>(appended, at most 64 MB each)"]
    ILOG["index-log-*<br/>(one per persist)"]
    SNAP["index snapshot<br/>(rewritten when the log gets long)"]
  end
  subgraph pc [".cache/caches-lsm"]
    META["meta.sqlite<br/>(lists the files)"]
    RUNS["run-*.sqlite of earlier builds"]
    RUNN["run-*.sqlite of this build"]
    META --> RUNS
    META --> RUNN
  end
  subgraph st [".cache/data/query-state, .cache/html-state"]
    HEAD["head.json<br/>(written last)"] --> PART["partition files of ~256 KB,<br/>named after their content"]
  end
```

A plugin cache read looks into the newest file that may have the key:

```mermaid
flowchart LR
  GET["cache.get(key)"] --> Fhash filter of the<br/>newest file: may have it?
  F -- yes --> READ["read that file"]
  READ -- "found" --> HIT["value"]
  READ -- "not there" --> NEXT["next older file"]
  F -- no --> NEXT
  NEXT --> F
```

What the layout changes:

- **Node datastore** (logfile store, `logFileDataStore({ segmented: true })`): a run appends its
  records to segment files of its own (`.cache/data/logfile/segment-*`, at most 64 MB each).
  Segments of earlier runs are only read, never written or truncated. Each `persist()` writes its
  index changes to a new `index-log-*` file, and the index snapshot is rewritten only when the log
  gets long. Compaction copies the live records of segments that are more than half garbage into
  the current one and deletes them, and merges the smallest segments when there are more than 64,
  copying at most 128 MB per build.
- **Plugin cache**: each build writes the entries it sets or deletes (and the caches it resets) into
  a new SQLite file (`.cache/caches-lsm/run-*.sqlite`), and `meta.sqlite` lists the files. A read
  looks into the newest file that may have the key (each thread keeps a compact hash filter per
  file). Uncommitted files are deleted by the next start: a run's writes still become permanent
  together with its nodes, as in the `"single"` layout, and query workers see each other's writes.
  Files are merged in size tiers at the end of a build (when there are more than 12, or a file is at
  least a quarter of the next older one's size), so a build sometimes rewrites a few small files
  and, rarely (once the plugin cache grew by about a quarter), the whole plugin cache. A listed file
  that is missing or damaged (e.g. a sync that stopped halfway) turns its entries and those of older
  files into misses, with a warning: plugins then do that work again.
- **Build state**: the incremental build state (`.cache/data/query-state/`, `.cache/html-state/`) is
  split into partition files of about 256 KB (at least 64 per map). A partition file is named after
  its content and written only when the content changed; a small `head.json` is written last and
  lists them. A build that stops before its head is written leaves the previous state intact.

In both layouts, the other small state files and the files of the SSR bundle (`.cache/page-ssr`,
built next to it and then moved in) are only written when their content changed.
