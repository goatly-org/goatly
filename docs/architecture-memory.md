# Architecture: memory and the worker pool

How builds of large sites stay within the machine's memory: the heap limits of the threads, the
adaptive pool of query workers and their budgets, the bounded caches, what happens when a worker
runs out of memory, and what is different on Bun. The measurements these numbers come from are in
[Large sites (100k+ pages)](benchmarks.md#large-sites-100k-pages).

## Contents

- [The adaptive worker pool](#the-adaptive-worker-pool)
- [When a worker runs out of memory](#when-a-worker-runs-out-of-memory)
- [Node](#node)
- [The cost of garbage collection](#the-cost-of-garbage-collection)
- [Garbage collection in query workers](#garbage-collection-in-query-workers)
- [Bun](#bun)
- [Settings](#settings)

## The adaptive worker pool

Every 250 ms the main thread samples the free memory and what its query workers hold, and decides
anew how much memory they may use and how many of them run (details under [Node](#node)). Nothing
in it is tuned to a size of machine or site: what it needs to know, it measures.

```mermaid
flowchart TD
  T["every 250 ms: sample the free memory"] --> P["the pool: free memory<br/>+ what the workers' heaps hold<br/>− what is left free"]
  P --> B["budgets: the pool in equal shares,<br/>no worker below what it needs<br/>(caches give way first)"]
  P -- "seats for more workers stayed free,<br/>and enough pages are left" --> G["start them, several at once<br/>(up to the configured number)"]
  P -- "one more would fit<br/>if caches gave way" --> H["a worker drops its caches<br/>and tells what it needs"]
  P -- "what the workers need<br/>doesn't fit" --> D["workers retire: render what they hold,<br/>save their caches and stop"]
  P -- "memory would run out<br/>before that helps" --> E["stop as many workers as it takes,<br/>largest first; build their pages again"]
  P -- "the system stalls for memory<br/>(PSI / macOS memory pressure)" --> F["the pool shrinks by the share<br/>of the time stalled"]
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
  thread samples the free memory and decides:
  - **The pool** – what the workers' heaps may hold together – is the free memory plus what their
    heaps took from the machine already, less what is left free. What a heap took is the most it
    held since it last dropped its caches: V8 keeps the pages of a heap that shrank until a
    collection that reduces memory.
  - **What is left free** is a floor the build never takes, 4 × √memory (in MB: 128 MB of 1 GB,
    256 MB of 4 GB, 512 MB of 16 GB, 1 GB of 64 GB; `GOATLY_MEMORY_RESERVE_MB=<MB>` sets it), and
    a margin for what other processes take before the workers can answer: the most they were seen
    to take within that time (about 2 s: a lower budget takes effect at a worker's next heap
    check, a retirement after a moment), halved every 10 s. A machine that was not watched yet
    gets a margin as large as the floor, which fades the same way as it is watched – and stays
    while the renderer bundles are built: the bundler's process is sure to take memory. The margin
    is never more than half of what the workers could have.
  - **Budgets** are the pool in equal shares (steps of 64 MB, at least 128 MB), set at once in
    both directions. A worker measures its heap against its budget (it drops its caches, sizes its
    batches and buffers results by it); a lower budget takes effect after the worker's current
    batch, without a message. No worker gets less than it needs: 1.25 × what its heap held after
    it dropped its caches, which the worker tells (see
    [Garbage collection in query workers](#garbage-collection-in-query-workers)), plus the results
    it keeps for rendering. A worker that never had to drop its caches may need as little as the
    least budget: caches give way before workers do.
  - **More workers** start when their seats stayed free: a seat is 1.25 × the largest need a
    worker told (before one did: the largest live heap of the workers that built pages for a
    moment – a worker that only loaded the site tells nothing yet) – at least 128 MB – plus what a
    worker takes beside its heap, which is measured as workers are added (64 MB before; a sample
    counts as 32 to 256 MB: what the main thread took or gave back meanwhile is in it). When the
    pool had room for seats beside what the running workers need for twice the time a worker
    takes to start (measured; at least 1 s), and the pages left take longer to build than the
    workers take to start, they start, several at once, up to the configured number
    (`renderWorkers`, `GOATLY_RENDER_WORKERS`, or the CPUs − 1, at most 16).
    The budgets leave the seats out first – caches are dropped for them –, and the workers start
    once that memory is free. When no seat fits and only caches may be in the way, the worker with
    the largest heap whose need is not known is asked to drop them (once), and tells what it needs.
  - **Workers retire** when what they need no longer fits – beside the floor and what other
    processes were seen to take – for a moment: as many as it takes render what they hold, save
    their caches and stop. A worker that had to go soon after it started makes the next start wait
    twice as long (up to 64 times; half as long again after a start that lasted).
  - **When memory runs out faster than that** (another process takes gigabytes within seconds: the
    free memory, less what was taken and what the build grew by within the last reaction time,
    would fall below the floor), as many workers as it takes are stopped at once – those that
    retire anyway, then the largest – and their pages are built again (that is no try of theirs);
    the last worker that builds pages only when less than half the floor is free.
  - **When the system keeps slowing down for memory** (Linux: tasks stalled for memory, PSI, for
    more than 0.7 s of the last 10 s; macOS: the memory pressure level critical, which counts as
    stalled 50% of the time), the pool is capped at what the workers hold, and every second the
    cap shrinks by the share of that second that was stalled: budgets go down, and workers retire
    once half a worker no longer fits. Without stalls the cap doubles every 10 s (stalled 7% of
    the time, the two cancel out) until it is out of the way. Stalls that pass change nothing: a
    container at its limit stalls for a moment whenever the kernel has to drop file cache. While
    macOS reports the level warn – memory is tight, which can last – no more workers start (nor
    at the level critical); none has to go for it.

  The CPUs are those the process may run on, on Linux at most the CPU quota of its cgroups,
  rounded down (`docker run --cpus=2`, a Kubernetes CPU limit: 2 CPUs, however many cores the host
  has). Node's `os.availableParallelism()` knows the CPU affinity and the quota of cgroup v2, not
  one of cgroup v1: with a quota of 1.5 CPUs there it counted all 4 CPUs of the machine (Node
  22.23). `GOATLY_CPU_COUNT=<n>` sets the CPUs, like Gatsby's `GATSBY_CPU_COUNT`, which is read
  as well: a number, `logical_cores` or `physical_cores` (Gatsby's default; here the default
  counts SMT siblings, as rendering gains from them and the pool follows the memory anyway).
  Gatsby's worker pool has one process less than its CPU count, too: the CPU left over is for the
  main thread and V8's collector threads (with 4 CPUs, a fourth worker built the 30,000 pages of
  the [GraphQL benchmark site](benchmarks.md#data-from-a-graphql-api) no faster than three, with a
  third more memory).

  With 2 CPUs that is one worker, which is the main thread alone, with little for the second CPU
  to do. A build of 8,000 pages and more gets two workers there (unless a number is configured):
  they built the 30,000 pages 18% faster than the main thread, with a third less memory (the
  whole build, on 2 CPUs by affinity and by a CPU quota; 31% faster for the 21,252 pages of the
  REST site), and rendered them 38% faster when only a template had changed. Smaller builds
  stay in the main thread – two workers cost more to start than they gain (4,954 pages: 5%
  slower, 9,905 pages: 10% faster) – and so does a build whose two workers don't both fit into
  memory at its start: one worker next to the main thread was 22% slower than the main thread
  alone. With a store shared between threads (the default), whether both fit is decided by what
  the workers of the last build that had workers told they need – what their heaps held after
  they had to drop their caches, or came back to since. Where none had to, the build only knows
  their heaps with the caches in them: an upper bound, which counts for no more than the 512 MB
  of a first build here, because a build that starts no worker measures nothing and would be
  decided by that bound again every time. So a need that workers told keeps both from starting
  where two seats of it don't fit (`--verbose` says so), until a build with more memory starts
  them again: if they have room for their caches then and tell nothing, the next build starts
  both as a first build does – and where they don't fit after all, one retires and they tell
  anew.

  The build starts as many workers as have a seat in the free memory, at least one (the memory
  that is free when they start: the main thread has collected the garbage of sourcing). Their
  heaps – the limit, the young generation and the budget they start with – are planned with the
  same memory, when they start (the young generation also by the pages of that run: a second
  run, for pages whose queries read SitePage nodes, has few). What a worker
  needs depends on the site (its heap holds the nodes and caches its page queries read): the build
  keeps the largest need of its workers in `.cache/worker-need.json` – and beside it the largest a
  worker told after it had to drop its caches (the heap of a worker that never had to is an upper
  bound: its caches are in it) –, and the next build plans
  with that – 512 MB when there is none yet (a custom store that is not shared between threads:
  about 1.25 × the main thread's heap plus 256 MB). A first build, which doesn't know, starts fewer
  workers than fit and adds the others within seconds, once the first ones told what they need
  (the 30,000 pages of the [GraphQL benchmark site](benchmarks.md#data-from-a-graphql-api) in a
  1 GB container: 1 worker at the start, 3 after 1.5 s).
  The free memory understates what the build can get: an OS frees more only once a process asks
  for it (it compresses or swaps out idle memory, other programs drop caches). On a quiet machine
  the margin fades and the workers take the memory down to the floor; what the OS frees then is
  free memory like any other, and makes room for larger budgets and more workers. The free memory
  is measured like the kernel does: on Linux the least of `MemAvailable` and every cgroup level's
  limit minus its usage, with clean file cache (e.g. the HTML the build writes) counted as free;
  on macOS like Activity Monitor (its memory pressure level every second, too). What the workers'
  heaps hold doesn't change the pool – what other processes and the rest of the build take does.
  `--verbose` logs every change.
  `GOATLY_WORKERS=<n>` starts a fixed number of workers instead (for the queries and the
  HTML; fewer, with a warning, when not that many fit at the start, into the memory that is free
  without the garbage of sourcing): their number and budgets stay as they were at the start, and
  `renderWorkers` / `GOATLY_RENDER_WORKERS` don't apply.

  When the main thread ran the page queries (few of them changed, or parallel query running is
  off) and 150 pages or more are rendered, render workers render them: as many as fit at 256 MB
  each beside 1 GB for the main thread, at most one per batch of 32 pages, planned once when
  rendering starts. If more would fit were all the memory of the build's process free, the main
  thread first gives back what rendering doesn't read – the decoded nodes, slim nodes and plugin
  cache values it keeps for reuse (read again if needed) and its garbage, as before query workers
  start – and plans with the memory that is free then. The views, indexes and results the query
  engine built stay: a query that runs again (in `onPostBuild`, say) takes longer to build them
  anew than their memory gains. With memory to spare nothing is released or collected.

  Measured in containers ([Little memory: the adaptive pool](benchmarks.md#little-memory-the-adaptive-pool)):
  the 30,000 pages of the GraphQL benchmark site build with 3 workers in 1 GB (budgets of 128 MB
  each), and in 3 GB of which another process takes 1.2 GB during the build. The
  [large profile](benchmarks.md#heavy-pages-the-large-profile) of that site doubles the build's
  memory within its last seconds: in 2–3 GB the pool stops one or two of its three workers there
  – in two of five builds in 2 GB all three, and the main thread built the last 63 and 73 pages. While another
  process held 1.5 GB of a 4 GB container, its three workers kept building with budgets of 192 MB
  instead of 832 MB. The kernel killed nothing in any of these builds, on Node and on Bun.

- Worker threads (query workers and render workers) get an equal share of the memory that is free
  when their run starts among them and the main thread as their heap limit (workers the adaptive
  pool adds later keep that plan – only their budgets follow the memory; the query workers of a
  fixed pool, `GOATLY_WORKERS`: of the memory that is free when the build plans it, without the
  garbage of sourcing), never less than Node's default (half the memory,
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
- Builds limit V8's heap growth by the memory that is free: a heap may grow to twice its live
  size before V8 collects its old generation while memory is plentiful, and to 1.5 times
  otherwise (see [The cost of garbage collection](#the-cost-of-garbage-collection);
  `GOATLY_HEAP_GROWING_PERCENT=<percent>` fixes it, `0` is V8's default, and then workers get
  Node's default limit). Without that, V8 lets a heap with a limit of 2 GB or more grow to about
  4× its live size before collecting.
- Worker threads with memory to themselves and 2,000 pages or more to build get a larger young
  generation than V8's 48 MB: 192 MB with a share of the free memory of 2 GB or more, 96 MB with
  1 GB (`GOATLY_WORKER_YOUNG_MB`).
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
  lists of images as nested objects). They may take a tenth of the heap (128–512 MB;
  `GOATLY_SLIM_NODES_MB` sets it): of a query worker's heap, and of the main thread's in a build
  (createPages' queries; it drops them before the query workers start). A type without slim nodes
  is decoded whole for each of its view sets and indexes, and connections decode the nodes of
  their results. With 128 MB, the main thread gave up the slim nodes of the API benchmark site's
  100,000 posts (an estimated 153 MB) in createPages, which then decoded every post twice;
  createPages took 2.35 s instead of 2.62 s (medians of 10 cold builds, less in 9 of them).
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

## The cost of garbage collection

A build allocates far more than it keeps: the nodes its queries decode, their results, the HTML –
a few hundred KB per page. What costs time is not the allocation but what is alive when V8
collects. A scavenge copies what survives in the young generation; what survives two of them moves
to the old generation, and there only a collection of the whole heap frees it. In a cold build of
the 98,862 pages of the [GraphQL benchmark site](benchmarks.md#data-from-a-graphql-api) V8's
helper threads – the collector's, mostly – used 55 s of CPU time beside the 102 s of the three
query workers; now 20 s beside 69 s, and the step takes 27 s instead of 47 s. Five changes, by
what they save:

- **Inline objects are tracked when a lookup can concern them.**
  `nodeModel.findRootNodeAncestor(object)` finds the node an object belongs to (a `frontmatter`,
  a block of a list) in a map of the objects of every node that was handed to a resolver: Gatsby
  walks each node when it hands it out. goatly did so whenever a resolver of the schema could look
  up a root – every resolver of a plugin or the site can, so every site with `createResolvers` or
  a source plugin built with gatsby-graphql-source-toolkit paid for it: a map entry per object of
  every node a query read, each to be found dead and cleared by the collector. On the benchmark
  site that was the largest single cost of the queries: a fifth of their time and 40% of what they
  allocated – and none of its resolvers ever looks up a root. Now a node is walked only when a
  lookup can concern it:
  - _goatly's own resolvers_ (`@fileByRelativePath`, and `@link`, `@dateformat` and `@proxy`
    with `fromNode`) ask about their source. The node types that hold such a field in an inline
    object – `MarkdownRemark` for `frontmatter.image: File @fileByRelativePath` – are walked when
    they are handed out; by the query executor only in queries that select such a field.
  - _Resolvers of plugins and the site_ may ask about any object, but few ever do. A node handed
    out is remembered by the node model of its query instead (up to 256 of them, the oldest are
    walked beyond that). The first `findRootNodeAncestor` the map can't answer walks them – so a
    lookup finds the objects of every node its query was given – and from then on the process
    walks every node when it hands it out, as before.
  - `nodeModel.trackInlineObjectsInRootNode(node)` walks the node at once, as in Gatsby.

  A lookup finds what it found before, with one exception: an object that a resolver took from a
  node in an _earlier_ query and kept without the node, when it asks for its root before any
  other lookup of the process went unanswered. Gatsby and earlier versions find the root; now that
  one lookup returns `null` (and the next ones find it for nodes handed out from then on). A
  plugin that keeps objects of nodes across queries calls
  `nodeModel.trackInlineObjectsInRootNode(node)` for them, or keeps the nodes.

- **The young generation of worker threads follows the memory.** V8's default is 48 MB (three
  semi-spaces of 16 MB): with a few hundred KB allocated per page, a scavenge every 30 pages or
  so, and what a page holds while it renders survives two of them. A worker whose share of the
  free memory is 2 GB or more gets 192 MB, one with 1 GB 96 MB, others V8's default – under
  memory pressure nothing changes, and neither for a worker with fewer than 2,000 pages to build
  (a small site, a build after an edit), which is done before it pays. With 192 MB the page query and HTML step of the 21,252-page
  REST site and the 30,000-page GraphQL site took 7–10% less time and CPU time for 65–100 MB more
  memory per worker; with 96 MB 4–6% less for 15–45 MB. `GOATLY_WORKER_YOUNG_MB=<MB>` sets it
  (`0`: V8's default); a `--max-semi-space-size` you pass to Node applies to every thread
  instead.
- **Heap growth follows the memory.** `--heap-growing-percent=50` keeps a heap within 1.5 times
  its live size, and V8 collects the old generation of a query worker (50–100 MB live) every
  25–50 MB it promotes. While the free memory is plentiful – 4 times what the build uses itself,
  and at least 2 GB – builds set 100% instead: 4% less time and 5–7% less CPU time for 50–180 MB
  more memory on the same two sites. It goes back to 50% when the free memory falls below 3 times
  what the build uses (or 1.5 GB), and at once when the memory governor of the query workers
  leaves its green zone. Every build looks at the memory once a second for as long as it runs –
  also one whose pages the main thread builds, one with `GOATLY_WORKERS`, and while render workers
  run; the page queries of the main thread, which keep the event loop from its timers, ask for
  that look themselves. So a heap's next limit is twice its live size at most, and it was
  computed while the free memory was 3 times all the build used. V8 reads the setting whenever it
  computes a heap's next limit, so a change reaches every running thread with its next collection
  of the old generation. `GOATLY_HEAP_GROWING_PERCENT=<percent>` fixes it.
- **Query workers don't keep nodes they read once.** The logfile store's cache of decoded nodes
  kept every node a thread read until thousands of others pushed it out: long enough to be moved
  to the old generation, where a node read once – the node of the page a query runs for – is
  garbage that only a full collection frees. In a query worker a node is now kept when it is
  decoded a second time (the author, the category, the site's settings); a node read for the
  first time stays for the next 32 reads, so the reads of one query get the same object. The main
  thread, where nodes are written, keeps what it reads as before: `createParentChildLink` writes
  a parent a plugin read – and may have changed – from the object in the cache.
- **Page files are written from parts.** The document is rendered around a placeholder for the
  page's markup (unless the site has an `html.js` of its own, which gets the markup), and the
  parts of the HTML and of page-data.json are encoded one after the other into a buffer the
  thread keeps, instead of being joined into a string of the whole file first: about 5% of what
  the threads allocated, and a copy of every page that was large enough to skip the young
  generation.

What a build gains depends on its queries and on the memory it finds: the GraphQL site with
98,862 pages builds 30% faster as a whole with 26% less peak memory, the REST site – whose
`@link` fields never tracked inline objects – 12% faster with more memory (1.5 instead of 1.2 GB
of 13 GB free). Bun takes part in what is not a setting of V8: the tracking, the cache and the
files (the step of the two GraphQL sites: 15–17% faster).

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
    above its budget – up to 70% of its heap limit. It tells the adaptive pool what it needs, which
    gives it a budget for that or retires a worker; in a fixed pool (`GOATLY_WORKERS`), where nothing does,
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
  built 11% slower with 3–8% less peak memory. `GOATLY_HEAP_GROWING_PERCENT` and
  `GOATLY_WORKER_YOUNG_MB` are for Node.

## Settings

| Setting                                       | What it changes                                                                                                |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `GOATLY_HEAP_LIMIT=<MB>` (`off`)              | the main thread's heap limit (and the workers', as in plain Node)                                              |
| `GOATLY_WORKER_HEAP_MB=<MB>`                  | the workers' heap limit (Node) or budget (Bun) alone                                                           |
| `GOATLY_MEMORY_RESERVE_MB=<MB>`               | the memory the adaptive pool never takes (default: 4 × √memory, see [Node](#node))                             |
| `GOATLY_WORKERS=<n>`                          | a fixed number of workers instead of the adaptive pool                                                         |
| `renderWorkers`, `GOATLY_RENDER_WORKERS`      | the most workers the adaptive pool starts (default: CPUs − 1; 2 CPUs: 2 from 8,000 pages on); `1`: main thread |
| `GOATLY_CPU_COUNT`, `GATSBY_CPU_COUNT`        | the CPUs that default counts: a number, `logical_cores` or `physical_cores`                                    |
| `GOATLY_HEAP_GROWING_PERCENT=<percent>` (`0`) | V8's heap growth, fixed (default: 100 while memory is plentiful, else 50; Node)                                |
| `GOATLY_WORKER_YOUNG_MB=<MB>` (`0`)           | the young generation of worker threads (default: by their memory; Node)                                        |
| `GOATLY_SLIM_NODES_MB`                        | the memory a thread (a query worker, the main thread) may use for slim nodes                                   |
| `cacheBytes` (logfile and SQLite stores)      | the encoded size of the decoded nodes each thread keeps                                                        |
| `--verbose`                                   | logs every change the adaptive pool makes                                                                      |
