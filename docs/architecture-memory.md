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
  A -- "the first worker's pages show<br/>what a worker needs, and more fit" --> G0["start the workers the start left out,<br/>several at a time"]
  A -- "after a stop: free for 2 s, nothing<br/>pushes back, enough pages left" --> G["start one more worker<br/>(up to the configured number)"]
  A -- "less memory the build may use" --> B["lower each worker's budget<br/>(after its current batch)"]
  A -- "memory gets low" --> C["budgets = the workers' heaps<br/>(they drop the caches they can do without)"]
  A -- "too low for them" --> D["workers retire: render what they hold,<br/>save their caches and stop"]
  A -- "memory runs out faster than that,<br/>or the engines' loads will take it" --> E["stop a worker at once (one that has<br/>answered nothing yet, else the largest),<br/>build its pages again"]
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
  - each worker's budget, an equal share of what the build may use less the memory of the
    workers' engines (loaded, or still to load): a worker measures its V8 heap against it (it
    drops its caches, sizes its batches and buffers results by it), and a lower budget takes
    effect after the worker's current batch, without a message;
  - when memory gets low, the workers' budgets are set to their heaps: they drop their caches –
    unless a worker dropped them before and had to build them again (it needs them, see
    [Garbage collection in query workers](#garbage-collection-in-query-workers): what helps then
    is the next step);
  - when it stays too low for them, workers retire: they render what they hold, save their caches
    and stop;
  - when memory runs out faster than that – another process takes gigabytes within seconds, or
    the types the workers' engines load right now will take it (a worker tells every 2,000 nodes
    what its load will still take, by the nodes loaded so far and those the type has – an
    estimate, without the last step its memory grew by, which may still be free) –, a
    worker is stopped at once and its pages are built again (that is no try of theirs): one that
    has not answered a query batch yet – it holds the least work, and may still load its nodes –,
    else the one with the largest heap and engine;
  - when the system slows down for memory (Linux: tasks stalled for it 20% of the time, PSI; macOS:
    memory pressure critical), one worker retires every 5 s;
  - when more workers fit, nothing pushes back and enough pages are left, they start, up to the
    configured number (`renderWorkers`, `GOATLY_RENDER_WORKERS`, or the CPUs − 1, at most 16):
    the workers the start left out as soon as what a worker needs is measured (see below), as many
    at once as fit; once a worker had to stop for memory, one at a time, when memory stayed free
    for 2 s. A worker stopped soon after it started makes the next one wait longer (20 s up to
    5 min), and the build then runs no more workers than were left – at least those that ran
    before the start – until 2 minutes passed without another stop soon after a start (twice as
    long after every further start that ends so, up to 32 minutes; a stall more than a minute
    after the last start does not begin them again, whatever caused it), or one more as soon as
    other processes free the memory a worker takes, on top of what was free at that start and at
    the stop: a machine that slows down before its free memory is used up would otherwise get
    the same worker started and retired every few minutes. A start counts once, however many
    workers a stall stops after it, and a later run of the same build keeps to that number while
    it holds.

  The CPUs are those the process may run on, on Linux at most the CPU quota of its cgroups,
  rounded down (`docker run --cpus=2`, a Kubernetes CPU limit: 2 CPUs, however many cores the host
  has). Node's `os.availableParallelism()` knows the CPU affinity and the quota of cgroup v2, not
  one of cgroup v1: with a quota of 1.5 CPUs there it counted all 4 CPUs of the machine (Node
  22.23). `GOATLY_CPU_COUNT=<n>` sets the CPUs, like Gatsby's `GATSBY_CPU_COUNT`, which is read
  as well: a number, `logical_cores` or `physical_cores` (Gatsby's default; here the default
  counts SMT siblings, as rendering gains from them and the pool follows the memory anyway).
  Gatsby's worker pool has one process less than its CPU count, too – with 2 CPUs that is one
  worker process there, and the main thread alone here (as on any machine with 2 CPUs).

  The build starts as many workers as fit, at least one, and it sets a worker's memory aside
  before the worker starts: most of it is the nodes its queries load into its engine (see below),
  which no budget, cache drop or collection takes back while the worker runs. Before any worker
  ran, what one needs is an estimate: for the engine what the main thread's engine held for
  `createPages` plus 1.5 KB for every node it had not loaded, × 1.5; for the heap 96 MB plus 1 MB
  per 4,096 nodes (a custom store that is not shared between threads: about 1.25 × the main
  thread's heap plus 256 MB); and 128 MB for the thread itself. The first worker starts with one
  page of every page query (at most 50, their queries one at a time: next to each other, one
  that reads `SitePage` nodes the workers don't have had that worker leave every page of the
  others to a second pass). Once it answered them, what a worker needs is measured –
  the largest engine of the run plus 1.25 × the largest live heap, at least 96 MB – and the
  workers the start left out follow at once, as many as fit by that (each takes its 128 MB
  beside); when that worker stops before, the estimate stays what a worker needs for this build.
  A build with enough memory starts all its workers at the start; one where the
  estimate was too careful has them once the first worker answered those pages – it has loaded
  their nodes then – and the added workers started (seconds on a site with many nodes); one where
  the nodes don't fit several times runs with the workers that fit. It keeps
  a reserve free (3% of the memory, 0.5–1.5 GB, with less than 4 GB of memory an eighth of it,
  more after fast drops; `GOATLY_MEMORY_RESERVE_MB=<MB>` sets it), aims to leave twice that
  free, and leaves room for the main thread beside the workers: an eighth of the memory while it
  builds the bundles (128–512 MB), a sixteenth afterwards (64–256 MB). The free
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
  HTML; fewer, with a warning, when not that many fit by the same estimate at the start – with a
  datastore the threads share at least one, as the main thread would hold every result until it
  renders): their number and budgets stay as they were at the start (the heaps share what the
  estimated engines leave), and `renderWorkers` / `GOATLY_RENDER_WORKERS` don't apply. Nothing
  measures what these workers take: where the estimate is too careful – it counts every node,
  also those no page query filters or sorts – a fixed pool runs fewer workers than would fit,
  where the adaptive pool starts the others after the first one's answer.

  The 50k-post [large profile](benchmarks.md#bigger-pages-the-large-profile) with 5 workers in a 6 GB cgroup, while another process took
  3.5 GB at 1 GB/s for 25 s: the fixed pool (`GOATLY_WORKERS=5`) ran the cgroup out of memory (the kernel killed the
  build on Node, the other process on Bun); the adaptive pool built every page (5 → 1 workers, 2
  of them stopped, 1.5 GB peak on Node, 1.8 GB on Bun). With 3.5 GB taken at the start and given
  back after 30 s it started 1 worker and grew to 5 (Bun: 3). On a quiet machine both are the same
  (40.8 s and 44.6 s of page queries, 2.3 GB peak).

  What a memory limit costs, with the workers counted by what their engines load and by what the
  first one measured ("after"), against a count by the heap a worker may fill, and a fixed pool
  that always ran its number ("before"): the step "run page queries and build static HTML" of two
  builds each on 4 CPUs (Node 22, real cgroup limits; no build was killed) – the 8,000-post
  [benchmark-api](benchmarks.md) site, and the same site with 400,000 more nodes that every page
  query filters and sorts (an engine of 640 MB per thread).

  | Site            | Memory                       | Before                                        | After                          |
  | --------------- | ---------------------------- | --------------------------------------------- | ------------------------------ |
  | 8,000 posts     | free (13 GB)                 | 9.4 s, 11.1 s – 3 workers                     | 10.7 s, 10.8 s – 3 workers     |
  |                 | 2,000 MB                     | 19.6 s, 20.6 s – 1 worker                     | 11.9 s, 12.2 s – 3 workers     |
  |                 | 1,000 MB                     | 21.2 s, 22.0 s – 1 worker                     | 15.5 s, 16.3 s – 1 → 2 workers |
  | + 400,000 nodes | free (13 GB)                 | 21.4 s, 22.5 s – 3 workers                    | 20.2 s, 24.2 s – 3 workers     |
  |                 | 6,000 MB                     | 20.2 s, 25.6 s – 3 workers, caches dropped 3× | 20.2 s, 20.7 s – 3 workers     |
  |                 | 3,500 MB                     | 21.8 s, 25.0 s – 2 workers, caches dropped 2× | 18.6 s, 19.3 s – 1 → 2 workers |
  |                 | 3,500 MB, `GOATLY_WORKERS=3` | 33.6 s, 34.4 s – 3 workers, caches dropped 9× | 22.3 s, 22.9 s – 1 worker      |

  With memory to spare nothing changes. With a limit, the build runs the workers that fit instead
  of one (2,000 MB), starts the second once the first has shown what one takes (1,000 MB and
  3,500 MB), and no worker dropped its caches for its heap budget. The fixed pool's three workers
  peaked at 3.0 GB of the 3.5 GB and kept dropping their caches; the one worker that fits by the
  estimate is faster, at 1.4 GB.

- Worker threads (query workers and render workers) get an equal share of the free memory among
  them and the main thread as their heap limit (query workers: of what their estimated engines
  leave of it), never less than Node's default (half the memory,
  up to 2 GB; 4 GB with 15 GB of memory or more). A limit is a ceiling, not memory set aside. A
  limit you set for Node (`--max-old-space-size` or `--max-old-space-size-percentage` in
  `NODE_OPTIONS` or the node arguments, or `GOATLY_HEAP_LIMIT=<MB>`) applies to every worker
  too, as in plain Node.
  `GOATLY_WORKER_HEAP_MB=<MB>` sets the workers' limit alone.
- Together these limits can be far more than the free memory (5 workers × 4 GB, or × the 6 GB of a
  `--max-old-space-size=6144`, on a machine with 10 GB free). They are fixed when a worker starts and
  stay its ceiling; the query workers' budgets stay below them (90%; `GOATLY_WORKER_HEAP_MB`
  caps them, too). With a fixed pool a worker's budget is its share of what the estimated engines
  leave of the free memory at the start (at least 256 MB).
  In a 5 GiB cgroup, 5 workers with a 6 GB limit each built the 50k-post large profile with
  3.2 GB of peak memory; without budgets the build ran out of memory at 4.8 GB.
- Builds limit V8's heap growth (`GOATLY_HEAP_GROWING_PERCENT`, default 50, `0` for V8's
  default, and then workers get Node's default limit). Without that, V8 lets a heap with a limit of
  2 GB or more grow to about 4× its live size before collecting.
- Until the bundles are built, query workers only run page queries (pages whose query result is
  still valid wait for the bundles in the main thread) and keep the results for rendering: up to a
  quarter of their heap budget, or until 60% of it is in use, then they wait (with a budget the
  worker's own heap nearly fills – the adaptive pool's when memory is short – until a quarter of
  it is in use on top of that heap as it was last collected, without the results it held then;
  before a worker of the adaptive pool waits for its heap, it collects its garbage once – again
  only once the last such collection's time is 5% of the time since, it waits meanwhile; the
  first worker's pages of every page query are never held back). Their first
  query batches are small, later ones follow the size of the results, and pages are rendered in
  chunks of at most 64 pages or 8 million characters of page data.
- A query worker whose live heap fills 70% of its budget drops its caches (plugin caches, decoded
  nodes) and collects garbage, at most every 8 batches – and less often when that
  doesn't help, see [Garbage collection in query workers](#garbage-collection-in-query-workers).
  The budget is for the V8 heap: the engine's memory is not measured against it.
- A query worker whose heap holds 512 MB or more beside the results it keeps for rendering renders its pages in a thread of its own: that thread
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
- The engine (one per thread, its own WebAssembly memory) loads nodes slim: a top-level field that
  takes more than 1 KB encoded (long strings, rich text, lists of images) is left out and read from
  the whole node when a query reads it. Whole nodes and nodes loaded by id are kept in caches
  bounded by their encoded size (16 MB each per thread). The main thread drops its engine before
  the workers start (a WebAssembly memory never shrinks; it goes with the engine).
- A worker's engine keeps the nodes of every type its queries filtered or sorted, and that memory
  is the adaptive pool's business, not the heap guard's: the pool counts it when it decides how
  many workers fit and what is left for their heaps (workers report it also while they load a
  type, every 2,000 nodes, with what the load will still take; `--verbose` logs it when a worker
  finishes). Dropping an engine to
  meet a budget only made its worker load the same nodes again – with engines of 642 MB, 3
  workers that dropped theirs 9 times took 28.6 s for a step that takes 16.2 s. A worker drops
  its engine only where that helps: when it retires with results to render (the rendering doesn't
  need the nodes), when the engine reaches 3 GiB between two batches (its memory ends at 4 GiB;
  after such a drop only once it is halfway between the size the next batch loads it to and
  4 GiB, never below 3 GiB – else an engine one batch fills that far would load the same nodes
  after every batch), and at the V8 heap limit when the engine holds 1,000 or more JS values for
  the heap (Node). A batch whose queries need more than what is left of the 4 GiB fails, with or
  without that rule.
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

A query worker's heap holds what its page queries leave in JS – the plugin caches, the nodes and
values its JS resolvers read, and (with the former JS query engine) the slim nodes, views and
indexes of the types they filter and sort, hundreds of MB for a large site; the engine keeps its
nodes in its own WebAssembly memory, outside the heap – and V8 pays for every collection of the old generation by the live heap (about a third of a second per GB when it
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
page queries in the former JS query engine with room for their slim nodes (`GOATLY_WASM_DATA=0`,
`GOATLY_SLIM_NODES_MB=1024`, settings it had: a live heap of 750–870 MB per worker), 3 workers on 4
cores, Node
22.23 – the step "run page queries and build static HTML":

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
  (else up to 4 GB); a fixed pool's budget is one of those or an equal share of what the
  estimated engines leave of the free memory (at least 256 MB).
  V8's flags in `NODE_OPTIONS` don't apply. Nothing stops a heap from growing beyond its budget, and
  no worker runs out of memory on its own: the adaptive pool stops workers before the system has no
  memory left; when it runs out anyway, the kernel kills the whole build (or another process).
  Fewer worker threads (`renderWorkers`) need less memory.
- A query worker's heap is measured without its engine's memory, which the pool counts beside
  (as on Node, where V8 counts none of it): JavaScriptCore counts a WebAssembly memory in the
  heap in use – twice once its buffer was read, as of the last full collection (while the memory
  grows, anything from none of it to about three times its size: a worker's heap reads too low or
  too high during a load, until the next full collection – JavaScriptCore's own, the one the
  adaptive pool asks for before the worker waits for its heap, or the one its heap check forces
  from 70% of its budget on). With it, a worker
  with an engine of 642 MB read as 1.4–1.6 GB of heap, and the pool ran 1 worker in a 4.5 GB
  cgroup (13.5 s for the queries and the HTML); without it the heaps read 130–160 MB and 3
  workers run (11.6 s), as on Node.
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
| `cacheBytes` (logfile and SQLite stores)        | the encoded size of the decoded nodes each thread keeps                         |
| `--verbose`                                     | logs every change the adaptive pool makes                                       |
