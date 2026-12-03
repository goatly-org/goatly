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
  A -- "memory gets low" --> C["budgets = the workers' heaps<br/>(they drop the caches they can do without)"]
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
  - when memory gets low, the workers' budgets are set to their heaps: they drop their caches –
    unless a worker dropped them before and had to build them again (it needs them, see
    [Garbage collection in query workers](#garbage-collection-in-query-workers): what helps then
    is the next step);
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

  The CPUs are those the process may run on, on Linux at most the CPU quota of its cgroups,
  rounded down (`docker run --cpus=2`, a Kubernetes CPU limit: 2 CPUs, however many cores the host
  has). Node's `os.availableParallelism()` knows the CPU affinity and the quota of cgroup v2, not
  one of cgroup v1: with a quota of 1.5 CPUs there it counted all 4 CPUs of the machine (Node
  22.23). `GOATLY_CPU_COUNT=<n>` sets the CPUs, like Gatsby's `GATSBY_CPU_COUNT`, which is read
  as well: a number, `logical_cores` or `physical_cores` (Gatsby's default; here the default
  counts SMT siblings, as rendering gains from them and the pool follows the memory anyway).
  Gatsby's worker pool has one process less than its CPU count, too – with 2 CPUs that is one
  worker process there, and the main thread alone here (as on any machine with 2 CPUs).

  The build starts as many workers as fit, at least one. What a worker needs depends on the site
  (its heap holds the nodes and caches its page queries read): the build keeps 1.25 × the highest
  live heap of a worker (at least 256 MB) in `.cache/worker-need.json`, and the next build plans
  with that – 512 MB when there is none yet (a custom store that is not shared between threads:
  about 1.25 × the main thread's heap plus 256 MB). Within a build the workers' reports only raise
  it, to 1.25 × a worker's live heap. One more worker starts during the run once at least 3 s of
  work is left (a start takes about a second).
  It keeps a reserve free (3% of the memory, 0.5–1.5 GB, more after fast drops;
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
- Production builds bundle in a child process (Node and Bun). Vite and Rolldown allocate their native
  memory with mimalloc, which keeps it after the build. Measured on macOS, that was about 750–850 MB
  of a site with 2,200 pages, about 40% of the build's peak. On Linux, the benchmark with 2,200 posts
  peaked lower with the child:
  - Node: the main process at 600 instead of 740 MB.
  - Bun: the main process at 680 instead of 835 MB, the whole process tree at 670–715 instead of
    810–850 MB.

  The child gives the memory back when it exits.
  - The main process runs onCreateWebpackConfig and onCreateBabelConfig one stage after the other
    (plugins may use what they set up in onPreInit). It sends their results to the child, with the
    pages, components and static query results. Babel settings that hold code make the child run
    onCreateBabelConfig itself.
  - The child loads the config and plugins and runs onPluginInit, like a query worker. Before and
    after onPluginInit, it applies the plain data of the main process's plugin options (e.g. what
    onPreBootstrap computed) in place.
  - The child runs onCreateViteConfig and the builds, because Vite configs and plugins are code and
    can't be sent. It has no nodes. Its plugin cache writes are logged under the main process's run.

  The cost is that the HTML waits 0.5–1 s longer for the bundles, because the child loads the config
  and plugins again. The total build time stayed the same.

- Until the bundles are built, query workers only run page queries (pages whose query result is
  still valid wait for the bundles in the main thread) and keep the results for rendering: up to a
  quarter of their heap limit, or until 60% of their heap is in use, then they wait. Their first
  query batches are small, later ones follow the size of the results, and pages are rendered in
  chunks of at most 64 pages or 8 million characters of page data.
- A query worker whose live heap fills 70% of its budget drops its caches (query engine, plugin
  caches, decoded nodes) and collects garbage, at most every 8 batches – and less often when that
  doesn't help, see [Garbage collection in query workers](#garbage-collection-in-query-workers).
- A query worker whose heap holds 512 MB or more beside the results it keeps for rendering (the
  node data of page queries that run in JS) renders its pages in a thread of its own: that thread
  holds the SSR bundle and one batch of pages (about 55 MB), so the garbage of rendering is not
  collected in the heap that holds the node data. Its heap limit is what the worker's heap leaves
  of the worker's limit (at least 256 MB). When it runs out of memory the worker is replaced like
  one that ran out of memory itself; when it can't be started the worker renders itself (Node
  only).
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
is forced, and a worker waits for it). What a worker's heap guard does depends on what its heap
fills:

- **The heap limit**, where V8 itself would run out of memory: at 70% of the limit in use – 15%
  more than the last release left, at most 85% – the worker drops its caches, at most every 8
  batches while that frees memory, at 85% at once. This is the only rule when the budget is the
  limit or less than 25% below it (a limit you set, the adaptive pool's largest budget), and on
  Bun, whose threads have no limit but their budget.
- **A budget below the limit** – a worker's share of the free memory – is not where a worker runs
  out of memory, and the guard keeps what it costs down:
  - _It doesn't drop what a worker needs._ A release after which the heap is back where it was
    (90% of it) dropped what the queries need: they built it again. From then on the caches stay
    until the heap is 15% above what it came back to, and the next release waits twice as long
    (16, 32, 64 batches; 8 again after a release that lasted 64 batches). The worker then stays
    above its budget – up to 70% of its heap limit. The adaptive pool sees its heap, and gives it a
    larger budget or retires a worker; in a fixed pool (`GOATLY_WORKERS`), where nothing does,
    a worker keeps such caches up to 125% of its budget. Before, a worker whose data filled
    70–100% of its budget dropped and rebuilt its caches every 8 batches.
  - _Forced collections are bounded._ The heap in use includes garbage, and only a collection
    tells how much. The guard takes what V8's own collections leave as the most that is live,
    forces one only when garbage may be 15% of the budget or a quarter of the live heap – not for
    what a few pages left – or when a release is due, and not while forced collections have taken
    more than 5% of the worker's time.
- **Rendering doesn't run in the heap that holds the node data** (see above).

The 8,652 pages of the API benchmark site with 400,000 more nodes that every page query sorts,
room for the slim nodes of the page queries (`GOATLY_SLIM_NODES_MB=1024`: a live heap of
750–870 MB per worker), 3 workers on 4 cores, Node 22.23 – the step "run page queries and build
static HTML":

| Workers' heap budget                            | Before                           | Now                  |
| ----------------------------------------------- | -------------------------------- | -------------------- |
| 2.6 GB (16 GB of memory free)                   | 17.4–19.1 s                      | 17.9–19.8 s          |
| 910 MB, a fixed pool (`GOATLY_WORKERS=3`)       | 110.7 s, caches dropped 38 times | 24.6–27.8 s, 3 times |
| 910 MB, the adaptive pool                       | 131.7 s, 53 times                | 24.7–25.2 s, 3 times |
| heap limit 900 MB (`GOATLY_WORKER_HEAP_MB=900`) | 63.2–79.8 s, 23–24 times         | 74.5 s, 23 times     |

(A range is of 2 or 3 runs, which differ by 1–2 s on this machine; a single number is one run.)
With the 910 MB budgets the
build peaked at 4.4–4.5 GB instead of 3.3–3.4 GB: what the workers need was in memory all the
time, not only between two releases (without a tight budget: 4.2–4.5 GB). The last row is the heap
limit itself, where nothing changed: a higher limit, or fewer workers, is what helps there.

Rendering in a thread of its own took 2.0 instead of 2.5 ms a page with these heaps (17.3 s
instead of 21.9 s of the workers' time for the 8,652 pages); with heaps of 220 MB it was the
slower way (2.4 instead of 2.1 ms a page), which is why only workers with large heaps do it.

V8's default heap growth (`GOATLY_HEAP_GROWING_PERCENT=0`) made the tight budgets much slower
before (294 s instead of 110.7 s: more garbage between two collections fills a budget sooner).
With this guard it is the faster setting where memory allows it – 16.6 s with the 2.6 GB budgets
and 24.5 s with the 910 MB ones, for 0.5–0.7 GB more peak memory (4.9 and 5.1 GB) – and builds
keep limiting the growth by default: a large site's main thread and workers would otherwise grow
to several times their live size before V8 collects.

The step's line and its parts tell when this happens, without `--verbose`:

```
success run page queries and build static HTML - 110.730s - 8652/8652 78/s - 3 workers, 8652 queries, caches dropped 38 times for memory, 29.702s of forced garbage collection
├─ run page queries - 107.990s (98%) - 8652 queries, 80/s, workers busy 233.699s in total, 114.458s of it collecting garbage
└─ build static HTML for pages - 108.493s (98%) - 8652 pages, 80/s, workers busy 21.961s in total
```

- `caches dropped … times for memory`: the releases of all workers. A number that grows with the
  pages means the workers' data doesn't fit their heap limit: fewer workers (`renderWorkers`,
  `GOATLY_RENDER_WORKERS`), a higher limit, or more memory help.
- `…s of forced garbage collection`: the time of all the collections the heap guards forced
  (between batches: not part of the workers' busy times), from a second.
- `…s of it collecting garbage`: the time V8's own collections paused the workers, shown from 10%
  of their busy time (and 1 s).
- `…s of it on a CPU`: the workers' CPU time, shown when it is less than 60% of their busy time.
  The rest of the time they waited: for a CPU (more threads than CPUs, a CPU quota), for the disk,
  or for work done elsewhere (jobs in the main thread, a plugin's native code or requests).

## Bun

On Bun, whose JavaScriptCore has no heap limit per thread (Bun ignores the `resourceLimits` of
worker threads):

- Worker threads get budgets instead: a query worker measures its heap against its budget, so it
  waits for the bundles and drops its caches at the same shares of it as of a heap limit on Node. The adaptive pool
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
