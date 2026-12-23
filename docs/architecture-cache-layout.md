# Architecture: the `.cache` layout

Containers and CI often carry `.cache` from one build to the next, as image layers or by syncing
files. goatly lays it out for that:

- An incremental build writes what changed into **new files**, and rewrites only small manifests.
- Files of earlier builds are only read, and deleted when they are merged or compacted.

How to carry `.cache` between builds is in [Incremental builds in Docker](docker.md).

- [Overview](#overview)
- [Node datastore](#node-datastore)
- [Plugin cache](#plugin-cache)
- [Build state](#build-state)

## Overview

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

| Path                                             | Holds                                 | Written when                                          |
| ------------------------------------------------ | ------------------------------------- | ----------------------------------------------------- |
| `.cache/data/logfile/`                           | the nodes (the default logfile store) | nodes change                                          |
| `.cache/caches-lsm/`                             | what plugins keep with `cache`        | plugins write, in a new file per build                |
| `.cache/data/query-state/`, `.cache/html-state/` | the state of incremental builds       | the content of a partition changes                    |
| `.cache/page-ssr/`                               | the SSR bundle                        | its content changes (built next to it, then moved in) |

The other small state files are only written when their content changed, too.

## Node datastore

- A run appends its records to **segment files** of its own (`segment-*`, at most 64 MB each).
  Segments of earlier runs are only read, never written or truncated.
- Each `persist()` writes its index changes to a new **index log** (`index-log-*`). The index
  snapshot is rewritten only when the log gets long.
- **Compaction** copies the live records of segments that are more than half garbage into the
  current one, and deletes those segments. When there are more than 64 segments, it merges the
  smallest. It copies at most 128 MB per build.

More about the store: [The logfile datastore](architecture-logfile-datastore.md).

## Plugin cache

Each build writes the entries it sets or deletes, and the caches it resets, into a new SQLite file
(`run-*.sqlite`). `meta.sqlite` lists the files. A read looks into the newest file that may have the
key. Each thread keeps a compact hash filter per file to know that:

```mermaid
flowchart LR
  GET["cache.get(key)"] --> F{"hash filter of the<br/>newest file: may have it?"}
  F -- yes --> READ["read that file"]
  READ -- "found" --> HIT["value"]
  READ -- "not there" --> NEXT["next older file"]
  F -- no --> NEXT
  NEXT --> F
```

- **Commit.** A run's writes become permanent together with its nodes. The next start deletes files
  that were not committed. Query workers see each other's writes.
- **Merging.** At the end of a build, files are merged in size tiers when there are more than 12, or
  when a file is at least a quarter of the next older one's size. So a build sometimes rewrites a
  few small files, and rarely (once the plugin cache grew by about a quarter) the whole plugin
  cache.
- **Damage.** When a listed file is missing or damaged, e.g. after a sync that stopped halfway, its
  entries and those of older files become misses, with a warning. Plugins then do that work again.

## Build state

The state of incremental builds is split into partition files of about 256 KB (at least 64 per map).
A partition file is named after its content and written only when the content changed. A small
`head.json` lists them and is written last, so a build that stops before that leaves the previous
state intact.
