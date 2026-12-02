# Architecture: memory and the worker pool

How builds of large sites stay within the machine's memory: the heap limits of the threads, the
adaptive pool of query workers and their budgets, the bounded caches, what happens when a worker
runs out of memory, and what is different on Bun. The measurements these numbers come from are in
[Large sites (100k+ pages)](benchmarks.md#large-sites-100k-pages).

## Contents

- [The adaptive worker pool](#the-adaptive-worker-pool)
- [When a worker runs out of memory](#when-a-worker-runs-out-of-memory)
- [Node](#node)
- [Garbage collection in query workers](#garbage-collection-in-query-workers)
- [Bun](#bun)
- [Settings](#settings)

## The adaptive worker pool

Every 250 ms the main thread samples the free memory and adjusts the query workers, cheapest
first (details under [Node](#node)):

```mermaid
flowchart TD
  T["every 250 ms: sample the free memory"] --> A{"what changed?"}
  A -- "free for 2 s, nothing pushes back,<br/>enough pages left" --> G["start one more worker<br/>(up to the configured number)"]
  A -- "less memory the build may use" --> B["lower each worker's budget<br/>(after its current batch)"]
  A -- "memory gets low" --> C["budgets = the workers' heaps<br/>(they drop their caches)"]
  A -- "too low for them" --> D["workers retire: render what they hold,<br/>save their caches and stop"]
  A -- "memory runs out faster than that" --> E["stop the largest worker at once,<br/>build its pages again"]
  A -- "the system stalls for memory<br/>(PSI 20% / macOS critical)" --> F["one worker retires every 5 s"]
```

## When a worker runs out of memory

```mermaid
flowchart LR
  OOM["worker runs out of memory"] --> R["replace it<br/>(2× the heap limit,<br/>then the main thread's)"]
  R --> B1["build its pages again<br/>in smaller batches"]
  B1 -- "out of memory again" --> B2["third try:<br/>each page alone"]
  B2 -- "out of memory alone" --> FAIL["the build fails<br/>and names the page"]
  R -- "no worker can be started" --> MAIN["the main thread<br/>builds the rest"]
```

## Node

- The CLI raises the main thread's V8 heap limit (about 2 GB by default) to 75% of the machine's
  memory. `GOATLY_HEAP_LIMIT=<MB>` sets it, `off` keeps Node's default.
- Query workers follow the memory that is free now, also while other processes on the machine take
  or give back memory during the build (an adaptive pool, on Node and Bun). Every 250 ms the main
  thread samples the free memory and adjusts, cheapest first:
  - each worker's budget, an equal share of what the build may use: a worker measures its heap
    against it (it drops its caches, sizes its batches and buffers results by it), and a lower
    budget takes effect after the worker's current batch, without a message;
  - when memory gets low, the workers' budgets are set to their heaps (they drop their caches);
  - when it stays too low for them, workers retire: they render what they hold, save their caches
    and stop;
  - when memory runs out faster than that (another process takes gigabytes within seconds), the
    largest worker is stopped at once and its pages are built again (that is no try of theirs);
  - when the system slows down for memory (Linux: tasks stalled for it 20% of the time, PSI; macOS:
    memory pressure critical), one worker retires every 5 s;
  - when memory stayed free for 2 s, nothing pushes back and enough pages are left, one more worker
    starts, up to the configured number (`renderWorkers`, `GOATLY_RENDER_WORKERS`, or the
    CPUs − 1, at most 16). A worker stopped soon after it started makes the next one wait longer
    (20 s up to 5 min).

  The CPUs are those the process may run on, on Linux at most the CPU quota of its cgroups
  (`docker run --cpus=2`, a Kubernetes CPU limit: 2 CPUs, however many cores the host has – Node's
  `os.availableParallelism()` only knows the CPU affinity). `GOATLY_CPU_COUNT=<n>` sets them, like
  Gatsby's `GATSBY_CPU_COUNT`, which is read as well: a number, `logical_cores` or
  `physical_cores` (Gatsby's default; here the default counts SMT siblings, as rendering gains
  from them and the pool follows the memory anyway). Gatsby's worker pool has one process less than
  its CPU count, too.

  The build starts as many workers as fit, at least one. What a worker needs depends on where its
  page queries run: in JS about 512 MB (a custom store that is not shared between threads: about
  1.25 × the main thread's heap plus 256 MB), more when a worker's live heap is larger; in WASM
  (every query of the run, the default for the logfile store) 256 MB until a worker reported for 5 s
  after the bundles were built (until then a worker hasn't loaded its renderer; before, the higher
  of both), then 1.25 × the recent peak of a worker's live heap and WASM memory plus 32 MB for its
  thread and what V8 keeps beside the heap, at least 64 MB – about 75–135 MB per worker for
  20k–100k posts (a worker measured 35–80 MB of heap there, and added about 90 MB of RSS at 100k;
  the governor settled at 86–134 MB). On Bun (not measured) 1.7 × the peak plus 64 MB, never less
  than 256 MB. If the store takes fewer queries than were lowered, the workers started beyond the
  JS count stop before they get pages, and the need is the JS one again – also when the WASM data
  side is given up during the run. It keeps
  a reserve free (3% of the memory, 0.5–1.5 GB, more after fast drops;
  `GOATLY_MEMORY_RESERVE_MB=<MB>` sets it), and aims to leave twice that free. The free
  memory understates what the build can get: an OS frees more only once a process asks for it (it
  compresses or swaps out idle memory, other programs drop caches). So while the build could use
  more memory – one more worker doesn't fit, or the workers' heaps fill their budgets – and nothing
  pushes back, it leaves 64 MB less free every second, down to 1.25 × the reserve; memory the OS
  frees then makes room for more workers. Memory pressure (Linux PSI: stalled 5% of the time;
  macOS: warn or critical) or other processes taking memory hands back half of what was taken every
  second, and while the system keeps slowing down the build leaves more free, up to 3 × the
  reserve. Afterwards it waits 20 s, and goes only half as deep as before (a step deeper again for
  every 30 s without trouble). The free memory is measured like the kernel does: on Linux the least
  of `MemAvailable` and every cgroup level's limit minus its usage, with clean file cache (e.g. the
  HTML the build writes) counted as free; on macOS like Activity Monitor (its memory pressure level
  every second, too). Only other processes change what the build may use – its own growth doesn't.
  `--verbose` logs every change.
  `GOATLY_WORKERS=<n>` starts a fixed number of workers instead (for the queries and the
  HTML; fewer, with a warning, when not that many fit at the start): their number and budgets stay
  as they were at the start, and `renderWorkers` / `GOATLY_RENDER_WORKERS` don't apply.

  The 50k-post [large profile](benchmarks.md#bigger-pages-the-large-profile) with 5 workers in a 6 GB cgroup, while another process took
  3.5 GB at 1 GB/s for 25 s: the fixed pool (`GOATLY_WORKERS=5`) ran the cgroup out of memory (the kernel killed the
  build on Node, the other process on Bun); the adaptive pool built every page (5 → 1 workers, 2
  of them stopped, 1.5 GB peak on Node, 1.8 GB on Bun). With 3.5 GB taken at the start and given
  back after 30 s it started 1 worker and grew to 5 (Bun: 3). On a quiet machine both are the same
  (40.8 s and 44.6 s of page queries, 2.3 GB peak).

- Worker threads (query workers and render workers) get an equal share of the free memory among
  them and the main thread as their heap limit, never less than Node's default (half the memory,
  up to 2 GB; 4 GB with 15 GB of memory or more). A limit is a ceiling, not memory set aside. A
  limit you set for Node (`--max-old-space-size` or `--max-old-space-size-percentage` in
  `NODE_OPTIONS` or the node arguments, or `GOATLY_HEAP_LIMIT=<MB>`) applies to every worker
  too, as in plain Node.
  `GOATLY_WORKER_HEAP_MB=<MB>` sets the workers' limit alone.
- Together these limits can be far more than the free memory (5 workers × 4 GB, or × the 6 GB of a
  `--max-old-space-size=6144`, on a machine with 10 GB free). They are fixed when a worker starts and
  stay its ceiling; the query workers' budgets stay below them (90%; `GOATLY_WORKER_HEAP_MB`
  caps them, too). With a fixed pool a worker's budget is its share of the free memory at the start.
  In a 5 GiB cgroup, 5 workers with a 6 GB limit each built the 50k-post large profile with
  3.2 GB of peak memory; without budgets the build ran out of memory at 4.8 GB.
- Builds limit V8's heap growth (`GOATLY_HEAP_GROWING_PERCENT`, default 50, `0` for V8's
  default, and then workers get Node's default limit). Without that, V8 lets a heap with a limit of
  2 GB or more grow to about 4× its live size before collecting.
- Until the bundles are built, query workers only run page queries (pages whose query result is
  still valid wait for the bundles in the main thread) and keep the results for rendering: up to a
  quarter of their heap limit, or until 60% of their heap is in use, then they wait. Their first
  query batches are small, later ones follow the size of the results, and pages are rendered in
  chunks of at most 64 pages or 8 million characters of page data.
- A query worker whose live heap fills 70% of its budget drops its caches (query engine, plugin
  caches, decoded nodes) and collects garbage, at most every 8 batches – and less often when that
  doesn't help, see [Garbage collection in query workers](#garbage-collection-in-query-workers).
- A query worker whose heap holds 512 MB or more (the node data of page queries that run in JS)
  renders its pages in a thread of its own, with the worker's heap limit: that thread holds the
  SSR bundle and one batch of pages (about 55 MB), so the garbage of rendering is not collected in
  the heap that holds the node data. When it runs out of memory the worker is replaced like one
  that ran out of memory itself.
- The caches are bounded by bytes, not only by entries, so large nodes (rich text, long bodies)
  don't multiply them: decoded nodes up to 64 MB of encoded nodes per query worker and 256 MB in
  the main thread (the logfile and SQLite stores' `cacheBytes` option), decoded plugin cache values
  up to 32 MB (128 MB) per cache, and cached query results up to 4 million ids per thread. The main
  thread drops its decoded nodes and plugin cache values before the query workers start.
- Query engine structures that outlive the nodes they were built from (views of filter and sort
  values, indexes, slim nodes) keep copies of the nodes' strings: msgpackr decodes a node's short
  strings as slices of one string of up to 6,000 characters, and keeping one id or date of a node
  would keep all of it (1.5–6 KB per node and view set instead of a few dozen bytes).
- Slim nodes leave out every top-level field of 2 KB or more (long strings, and rich text or
  lists of images as nested objects). In query workers they may take a tenth of the heap (128–512
  MB; `GOATLY_SLIM_NODES_MB` sets it): a type without slim nodes is decoded whole for each
  of its view sets and indexes.
- A query worker runs at most 8 page queries of a batch at a time, and renders its pages one at a
  time, each written before the next one renders (see [Decision: writing the pages](decisions-writing-pages.md)).
- A worker that runs out of memory is replaced and the pages it held are built again, those it was
  building in smaller batches, the third time alone. The replacement gets twice the heap limit, then
  the main thread's, unless you set one. A page that runs out of memory alone on its third try fails
  the build with an error that names it. When no query worker can be started any more, the main
  thread builds the rest.
- One allocation that doesn't fit (e.g. a huge string) aborts the whole process instead ("FATAL
  ERROR … JavaScript heap out of memory"): raise the limit of the thread that ran out
  (`GOATLY_HEAP_LIMIT` for the main thread, `GOATLY_WORKER_HEAP_MB` for workers), or
  build all pages in the main thread with `renderWorkers: 1` in gatsby-config (or
  `GOATLY_RENDER_WORKERS=1` when gatsby-config doesn't set `renderWorkers`).

## Garbage collection in query workers

A query worker's heap holds what its page queries read – with queries in JS the slim nodes, views
and indexes of the types they filter and sort, hundreds of MB for a large site – and V8 pays for
every collection of the old generation by the live heap (about a third of a second per GB when it
is forced, and a worker waits for it). Three things keep that cost down:

- **The heap guard doesn't drop what a worker needs.** It drops the caches when the live heap
  reaches 70% of the budget – 15% more than the last release left, at most 85%. A release after
  which the heap comes back to where it was (90% of it, within 64 batches) dropped what the
  queries need: they built it again. From then on the caches stay until the heap is 15% above
  what it came back to, and the next release waits twice as long (16, 32, 64 batches). The worker
  then stays above its budget; the adaptive pool sees its heap, and gives it a larger budget or
  retires a worker. Before, a worker whose data filled 70–100% of its budget dropped and rebuilt
  its caches every 8 batches. Close to the heap limit itself (70% of it in use, e.g. with a
  `GOATLY_WORKER_HEAP_MB` just above what a worker needs) nothing holds a release back: there a
  worker would run out of memory instead.
- **Forced collections are bounded.** The heap in use includes garbage, and only a collection
  tells how much. The guard learns the live heap from V8's own collections, and forces one only
  when garbage may be 15% of the budget or a quarter of the live heap – not for what a few pages
  left – and not while forced collections have taken more than 5% of the worker's time (unless the
  heap is close to its limit).
- **Rendering doesn't run in the heap that holds the node data** (see above).

The 8,652 pages of the API benchmark site with 400,000 more nodes that every page query sorts,
page queries in JS and room for their slim nodes (`GOATLY_WASM_DATA=0`,
`GOATLY_SLIM_NODES_MB=1024`: a live heap of 750–870 MB per worker), 3 workers on 4 cores, Node
22.23 – the step "run page queries and build static HTML":

| Workers' heap budget                            | Before                           | Now              |
| ----------------------------------------------- | -------------------------------- | ---------------- |
| 2.6 GB (16 GB of memory free)                   | 17.2 s                           | 17.6 s           |
| 910 MB, a fixed pool (`GOATLY_WORKERS=3`)       | 110.7 s, caches dropped 38 times | 24.8 s, 3 times  |
| 910 MB, the adaptive pool                       | 131.7 s, 53 times                | 24.8 s, 3 times  |
| heap limit 900 MB (`GOATLY_WORKER_HEAP_MB=900`) | 63.2 s, 23 times                 | 78.3 s, 24 times |

With the 910 MB budgets the build peaked at 4.3 GB instead of 3.4 GB: what the workers need was
in memory all the time, not only between two releases (without any budget: 4.3 GB). The last row
is the heap limit itself, where the caches are still dropped every 8 batches: a higher limit, or
fewer workers, is what helps there. V8's default heap growth (`GOATLY_HEAP_GROWING_PERCENT=0`)
made the tight budgets slower before (294 s instead of 110.7 s: more garbage between two
collections fills a budget sooner).

The step's line and its parts tell when this happens, without `--verbose`:

```
success run page queries and build static HTML - 110.730s - 8652/8652 78/s - 3 workers, 8652 queries, caches dropped 38 times for memory (29.702s)
├─ run page queries - 107.990s (98%) - 8652 queries, 80/s, workers busy 233.699s in total, 114.458s of it collecting garbage
└─ build static HTML for pages - 108.493s (98%) - 8652 pages, 80/s, workers busy 21.961s in total
```

- `caches dropped … times for memory (…s)`: the releases of all workers, and the time their
  forced collections took (between batches: not part of the workers' busy times). A number that
  grows with the pages means the workers' data doesn't fit their heap limit: fewer workers
  (`renderWorkers`, `GOATLY_RENDER_WORKERS`), a higher limit, or more memory help.
- `…s of it collecting garbage`: the time V8's own collections paused the workers, shown from 10%
  of their busy time (and 1 s).
- `…s of it on a CPU`: the workers' CPU time, shown when it is less than 60% of their busy time –
  they waited, for a CPU (more threads than CPUs, a CPU quota) or for the disk.

## Bun

On Bun, whose JavaScriptCore has no heap limit per thread (Bun ignores the `resourceLimits` of
worker threads):

- Worker threads get budgets instead: a query worker measures its heap against its budget, so it
  waits for the bundles and drops its caches at the same shares of it as on Node. The adaptive pool
  sets them as on Node, up to `GOATLY_WORKER_HEAP_MB=<MB>` or `GOATLY_HEAP_LIMIT=<MB>`
  (else up to 4 GB); a fixed pool's budget is one of those or an equal share of the free memory.
  V8's flags in `NODE_OPTIONS` don't apply. Nothing stops a heap from growing beyond its budget, and
  no worker runs out of memory on its own: the adaptive pool stops workers before the system has no
  memory left; when it runs out anyway, the kernel kills the whole build (or another process).
  Fewer worker threads (`renderWorkers`) need less memory.
- A small budget lowers the peak memory: with `GOATLY_WORKER_HEAP_MB=150` the 20k-post
  benchmark peaked at 1.3 GB instead of 1.6 GB (−17%) and took about 4% longer (within the
  variation between runs); with 256 MB, 3% less memory.
- JavaScriptCore's heap growth is kept (heaps grow to about twice their live size before a full
  collection, about 3× on machines with 16 GiB of memory or more). Limiting it costs more time than
  it saves memory: with `BUN_JSC_smallHeapGrowthFactor=1.5` (read when Bun starts) the benchmark
  built 11% slower with 3–8% less peak memory. `GOATLY_HEAP_GROWING_PERCENT` is for Node.

## Settings

| Setting                                         | What it changes                                                                 |
| ----------------------------------------------- | ------------------------------------------------------------------------------- |
| `GOATLY_HEAP_LIMIT=<MB>` (`off`)                | the main thread's heap limit (and the workers', as in plain Node)               |
| `GOATLY_WORKER_HEAP_MB=<MB>`                    | the workers' heap limit (Node) or budget (Bun) alone                            |
| `GOATLY_MEMORY_RESERVE_MB=<MB>`                 | the memory the adaptive pool keeps free                                         |
| `GOATLY_WORKERS=<n>`                            | a fixed number of workers instead of the adaptive pool                          |
| `renderWorkers`, `GOATLY_RENDER_WORKERS`        | the most workers the adaptive pool starts (default: CPUs − 1); `1`: main thread |
| `GOATLY_CPU_COUNT`, `GATSBY_CPU_COUNT`          | the CPUs that default counts: a number, `logical_cores` or `physical_cores`     |
| `GOATLY_HEAP_GROWING_PERCENT` (default 50, `0`) | V8's heap growth (Node only)                                                    |
| `GOATLY_SLIM_NODES_MB`                          | the memory a query worker may use for slim nodes                                |
| `cacheBytes` (logfile and SQLite stores)        | the encoded size of the decoded nodes each thread keeps                         |
| `--verbose`                                     | logs every change the adaptive pool makes                                       |
