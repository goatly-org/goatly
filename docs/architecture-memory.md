# Architecture: memory and the worker pool

How builds of large sites stay within the machine's memory.

**In short:**

- Page queries and HTML run in worker threads. The **adaptive pool** decides every 250 ms how many
  of them run and how much memory each may use, from the memory that is free now.
- A worker that comes near its budget **drops its caches**. A worker that runs out of memory anyway
  is **replaced**, and its pages are built again.
- Most sites need no settings. If a build runs out of memory, see [When a build runs out of
  memory](#when-a-build-runs-out-of-memory) and [Settings](#settings).

Contents:

- [Settings](#settings)
- [When a build runs out of memory](#when-a-build-runs-out-of-memory)
- [The adaptive pool](#the-adaptive-pool)
  - [The size of the pool](#the-size-of-the-pool)
  - [Budgets](#budgets)
  - [Starting workers](#starting-workers)
  - [Retiring and stopping workers](#retiring-and-stopping-workers)
  - [When the system stalls for memory](#when-the-system-stalls-for-memory)
  - [How many workers a build starts with](#how-many-workers-a-build-starts-with)
  - [CPUs](#cpus)
  - [A fixed number of workers](#a-fixed-number-of-workers)
  - [Measured in containers](#measured-in-containers)
- [Heap limits](#heap-limits)
- [Bundling in a child process](#bundling-in-a-child-process)
- [What query workers keep](#what-query-workers-keep)
- [Render workers](#render-workers)
- [The cost of garbage collection](#the-cost-of-garbage-collection)
- [Garbage collection in query workers](#garbage-collection-in-query-workers)
- [Bun](#bun)

The measurements are in [Large sites (100k+ pages)](benchmarks.md#large-sites-100k-pages) and
[Little memory: the adaptive pool](benchmarks.md#little-memory-the-adaptive-pool). Unless a section
says otherwise, it is about Node.js. [Bun](#bun) lists what is different there.

## Settings

| Setting                                       | What it changes                                                                                                |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `GOATLY_HEAP_LIMIT=<MB>` (`off`)              | the main thread's heap limit (and the workers', as in plain Node)                                              |
| `GOATLY_WORKER_HEAP_MB=<MB>`                  | the workers' heap limit (Node) or budget (Bun) alone                                                           |
| `GOATLY_MEMORY_RESERVE_MB=<MB>`               | the memory the adaptive pool never takes (default: 4 × √memory, see [What is left free](#what-is-left-free))   |
| `GOATLY_WORKERS=<n>`                          | a fixed number of workers instead of the adaptive pool                                                         |
| `renderWorkers`, `GOATLY_RENDER_WORKERS`      | the most workers the adaptive pool starts (default: CPUs − 1; 2 CPUs: 2 from 8,000 pages on); `1`: main thread |
| `GOATLY_CPU_COUNT`, `GATSBY_CPU_COUNT`        | the CPUs that default counts: a number, `logical_cores` or `physical_cores`                                    |
| `GOATLY_HEAP_GROWING_PERCENT=<percent>` (`0`) | V8's heap growth, fixed (default: 100 while memory is plentiful, else 50; Node)                                |
| `GOATLY_WORKER_YOUNG_MB=<MB>` (`0`)           | the young generation of worker threads (default: by their memory; Node)                                        |
| `GOATLY_SLIM_NODES_MB`                        | the memory a query worker may use for slim nodes                                                               |
| `cacheBytes` (logfile and SQLite stores)      | the encoded size of the decoded nodes each thread keeps                                                        |
| `--verbose`                                   | logs every change the adaptive pool makes                                                                      |

## When a build runs out of memory

What goatly does when a worker runs out of memory:

```mermaid
flowchart LR
  OOM["worker runs out of memory"] --> R["replace it<br/>(2× the heap limit,<br/>then the main thread's)"]
  R --> B1["build its pages again<br/>in smaller batches"]
  B1 -- "out of memory again" --> B2["third try:<br/>each page alone"]
  B2 -- "out of memory alone" --> FAIL["the build fails<br/>and names the page"]
  R -- "no worker can be started" --> MAIN["the main thread<br/>builds the rest"]
```

- **A worker** that runs out of memory is replaced, and the pages it held are built again: those it
  was building in smaller batches, the third time each page alone. The replacement gets twice the
  heap limit, then the main thread's, unless you set one.
- **A page** that runs out of memory alone on its third try fails the build with an error that names
  it.
- **When no query worker can be started any more**, the main thread builds the rest.

One allocation that doesn't fit, e.g. a huge string, aborts the whole process instead (`FATAL ERROR
… JavaScript heap out of memory`). Then you can:

- raise the limit of the thread that ran out: `GOATLY_HEAP_LIMIT` for the main thread,
  `GOATLY_WORKER_HEAP_MB` for workers
- build all pages in the main thread, with `renderWorkers: 1` in gatsby-config (or
  `GOATLY_RENDER_WORKERS=1` when gatsby-config doesn't set it)

## The adaptive pool

Every 250 ms the main thread samples the free memory and what its query workers hold, and decides
how much memory they may use and how many of them run. This also follows other processes on the
machine that take or give back memory during the build. Nothing in it is tuned to a size of machine
or site: what it needs to know, it measures. `--verbose` logs every change.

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

### The size of the pool

The pool is what the workers' heaps may hold together:

> the free memory + what their heaps took from the machine already − what is left free

What a heap took is the most it held since it last dropped its caches, because V8 keeps the pages of
a heap that shrank until a collection that reduces memory.

**How the free memory is measured.** Like the kernel does. On Linux it is the least of
`MemAvailable` and every cgroup level's limit minus its usage, with clean file cache (e.g. the HTML
that the build writes) counted as free. On macOS it is measured like in Activity Monitor. What the
workers' heaps hold doesn't change the pool; what other processes and the rest of the build take
does.

The free memory understates what the build can get. An OS frees more only once a process asks for
it: it compresses or swaps out idle memory, and other programs drop caches. On a quiet machine the
workers take the memory down to the floor (see below). What the OS frees then makes room for larger
budgets and more workers.

#### What is left free

Two amounts stay free:

- **The floor**, which the build never takes: 4 × √memory. `GOATLY_MEMORY_RESERVE_MB=<MB>` sets it.

  | Memory of the machine |   1 GB |   4 GB |  16 GB | 64 GB |
  | --------------------- | -----: | -----: | -----: | ----: |
  | Floor                 | 128 MB | 256 MB | 512 MB |  1 GB |

- **A margin** for what other processes take before the workers can answer. It is the most they were
  seen to take within that time (about 2 s: a lower budget takes effect at a worker's next heap
  check, a retirement after a moment), halved every 10 s. A machine that was not watched yet gets a
  margin as large as the floor, which fades in the same way. It stays while the renderer bundles are
  built, because the bundler's process is sure to take memory. The margin is never more than half of
  what the workers could have.

### Budgets

A budget is what a worker's heap may hold. A worker drops its caches, sizes its batches, and buffers
results by it.

- Budgets are the pool in equal shares, in steps of 64 MB and at least 128 MB. They are set at once
  in both directions. A lower budget takes effect after the worker's current batch.
- No worker gets less than it needs: 1.25 × what its heap held after it dropped its caches, plus the
  results it keeps for rendering. The worker tells the pool this number.
- A worker that never had to drop its caches may need as little as the least budget. Caches give way
  before workers do.

### Starting workers

A **seat** is the memory that one more worker takes:

- 1.25 × the largest need that a worker told, and at least 128 MB. Before a worker told one, the
  largest live heap of the workers that built pages for a moment counts.
- plus what a worker takes beside its heap. This is measured as workers are added. (It is 64 MB
  before that. A sample counts as 32 to 256 MB, because it contains what the main thread took or
  gave back meanwhile.)

More workers start when both are true:

- The pool had room for their seats, beside what the running workers need, for twice the time that a
  worker takes to start (measured, at least 1 s).
- The pages that are left take longer to build than the workers take to start.

They start several at once, up to the configured number (`renderWorkers`, `GOATLY_RENDER_WORKERS`,
or the CPUs − 1, at most 16). The budgets leave the seats out first, so caches are dropped for them,
and the workers start once that memory is free.

When no seat fits and only caches may be in the way, the worker with the largest heap whose need is
not known is asked once to drop them. It then tells what it needs.

### Retiring and stopping workers

- **Workers retire** when what they need no longer fits for a moment, beside the floor and what
  other processes were seen to take. As many as it takes render what they hold, save their caches,
  and stop. When a worker had to go soon after it started, the next start waits twice as long (up to
  64 times; half as long again after a start that lasted).
- **Workers are stopped at once** when memory runs out faster than that, e.g. when another process
  takes gigabytes within seconds. This is when the free memory, less what was taken and what the
  build grew by within the last reaction time, would fall below the floor. Those that retire anyway
  go first, then the largest. Their pages are built again, and this doesn't count as a try. The last
  worker that builds pages is only stopped when less than half the floor is free.

### When the system stalls for memory

The pool also shrinks when the system keeps slowing down for memory:

- **On Linux:** tasks stalled for memory (PSI) for more than 0.7 s of the last 10 s.
- **On macOS:** the memory pressure level is critical, which counts as stalled 50% of the time.

The pool is then capped at what the workers hold. Every second the cap shrinks by the share of that
second that was stalled: budgets go down, and workers retire once half a worker no longer fits.
Without stalls the cap doubles every 10 s until it is out of the way. (At 7% of the time stalled,
the two cancel out.)

Stalls that pass change nothing. A container at its limit stalls for a moment whenever the kernel
has to drop file cache. While macOS reports the level warn, which can last, no more workers start,
but none has to go for it.

### How many workers a build starts with

As many as have a seat in the memory that is free when they start, and at least one. The main thread
has collected the garbage of sourcing by then. The workers' heaps (the limit, the young generation,
and the first budget) are planned with the same memory.

What a worker needs depends on the site, because its heap holds the nodes and caches that its page
queries read. So the build keeps two numbers in `.cache/worker-need.json`, and the next build plans
with them:

- the largest need of its workers
- the largest need that a worker told after it had to drop its caches. (The heap of a worker that
  never had to is an upper bound: its caches are in it.)

**A first build** plans with 512 MB. (With a custom store that is not shared between threads: about
1.25 × the main thread's heap plus 256 MB.) So it starts fewer workers than fit, and adds the others
within seconds, once the first ones told what they need. An example is the 30,000 pages of the
[GraphQL benchmark site](benchmarks.md#data-from-a-graphql-api) in a 1 GB container: 1 worker at the
start, 3 after 1.5 s.

### CPUs

The default number of workers is the number of CPUs minus one, and at most 16. The CPU that is left
over is for the main thread and V8's collector threads. With 4 CPUs, a fourth worker built the
30,000 pages of the GraphQL benchmark site no faster than three, with a third more memory. (Gatsby's
worker pool has one process less than its CPU count, too.)

**Which CPUs count.** Those that the process may run on, and on Linux at most the CPU quota of its
cgroups, rounded down. With `docker run --cpus=2` or a Kubernetes CPU limit of 2, that is 2 CPUs,
however many cores the host has. (Node's `os.availableParallelism()` knows the CPU affinity and the
quota of cgroup v2, but not one of cgroup v1.)

`GOATLY_CPU_COUNT` sets the number, like Gatsby's `GATSBY_CPU_COUNT`, which is read as well: a
number, `logical_cores`, or `physical_cores`. Gatsby's default is `physical_cores`. goatly counts
SMT siblings, because rendering gains from them and the pool follows the memory anyway.

#### Builds on 2 CPUs

By the rule above this is one worker, which is the main thread alone. Builds of 8,000 pages and more
get two workers there, unless a number is configured:

| On 2 CPUs                             | Two workers, compared with the main thread alone |
| ------------------------------------- | ------------------------------------------------ |
| 30,000 pages, whole build             | 18% faster, with a third less memory             |
| 30,000 pages, only a template changed | rendering is 38% faster                          |
| 21,252 pages of the REST site         | 31% faster                                       |
| 9,905 pages                           | 10% faster                                       |
| 4,954 pages                           | 5% slower                                        |

A build whose two workers don't both fit into memory at its start stays in the main thread as well:
one worker next to the main thread was 22% slower than the main thread alone.

With a store that is shared between threads (the default), whether both fit is decided by the need
that workers told in the last build that had workers. If two seats of it don't fit, both stay out
(`--verbose` says so), until a build with more memory starts them again. If those workers then have
room for their caches and tell nothing, the next build starts both, as a first build does. Where
they don't fit after all, one retires, and they tell anew.

Where no worker had to drop its caches, the build only knows heaps with the caches in them. That
upper bound counts for no more than the 512 MB of a first build, because a build that starts no
worker measures nothing and would be decided by the same bound every time.

### A fixed number of workers

`GOATLY_WORKERS=<n>` starts a fixed number of workers for the queries and the HTML. Their number and
budgets stay as they were at the start, and `renderWorkers` and `GOATLY_RENDER_WORKERS` don't apply.
When not that many fit at the start, into the memory that is free without the garbage of sourcing,
fewer start, with a warning.

### Measured in containers

The kernel killed nothing in any of these builds, on Node and on Bun ([the
numbers](benchmarks.md#little-memory-the-adaptive-pool)):

- The 30,000 pages of the GraphQL benchmark site build with 3 workers in 1 GB, with budgets of 128
  MB each, and in 3 GB of which another process takes 1.2 GB during the build.
- The [large profile](benchmarks.md#heavy-pages-the-large-profile) of that site doubles the build's
  memory within its last seconds. In 2–3 GB the pool stops one or two of its three workers there. In
  two of five builds in 2 GB it stopped all three, and the main thread built the last 63 and 73
  pages.
- While another process held 1.5 GB of a 4 GB container, the three workers of the large profile kept
  building, with budgets of 192 MB instead of 832 MB.

## Heap limits

**The main thread.** The CLI raises V8's heap limit (about 2 GB by default) to 75% of the machine's
memory. `GOATLY_HEAP_LIMIT=<MB>` sets it, and `off` keeps Node's default.

**Worker threads** (query workers and render workers). Their limit is an equal share of the memory
that is free when their run starts, divided among them and the main thread. It is never less than
Node's default (half the memory, up to 2 GB; 4 GB with 15 GB of memory or more).

- Workers that the adaptive pool adds later keep that plan. Only their budgets follow the memory.
- With a fixed pool (`GOATLY_WORKERS`), the free memory is the one when the build plans it, without
  the garbage of sourcing.
- A limit that you set for Node applies to every worker, too, as in plain Node:
  `--max-old-space-size` or `--max-old-space-size-percentage` in `NODE_OPTIONS` or the node
  arguments, or `GOATLY_HEAP_LIMIT=<MB>`.
- `GOATLY_WORKER_HEAP_MB=<MB>` sets the workers' limit alone.

**Limits and budgets.** A limit is a ceiling, not memory that is set aside, and it is fixed when a
worker starts. Together the limits can be far more than the free memory: 5 workers × 4 GB, or × the
6 GB of `--max-old-space-size=6144`, on a machine with 10 GB free. The budgets of the query workers
stay below them (at most 90%; `GOATLY_WORKER_HEAP_MB` caps them, too). With a fixed pool, a worker's
budget is its share of the free memory at the start.

In a 5 GiB cgroup, 5 workers with a 6 GB limit each built the 50k-post large profile with 3.2 GB of
peak memory. Without budgets the build ran out of memory at 4.8 GB.

**Heap growth.** Without a setting, V8 lets a heap with a limit of 2 GB or more grow to about 4× its
live size before it collects. goatly limits this to twice the live size while memory is plentiful,
and to 1.5 times otherwise. `GOATLY_HEAP_GROWING_PERCENT=<percent>` fixes it. `0` is V8's default,
and then workers get Node's default limit. See [The cost of garbage
collection](#the-cost-of-garbage-collection).

**Young generation.** Worker threads with memory to themselves and 2,000 pages or more to build get
a larger one than V8's 48 MB: 192 MB with a share of the free memory of 2 GB or more, 96 MB with 1
GB (`GOATLY_WORKER_YOUNG_MB`).

## Bundling in a child process

Production builds bundle in a child process, on Node and Bun. Vite and Rolldown allocate their
native memory with mimalloc, which keeps it after the build. The child gives it back when it exits:

| Peak memory                                  | In the main process | With the child |
| -------------------------------------------- | ------------------: | -------------: |
| Node, main process (Linux, 2,200 posts)      |              740 MB |         600 MB |
| Bun, main process (Linux, 2,200 posts)       |              835 MB |         680 MB |
| Bun, whole process tree (Linux, 2,200 posts) |          810–850 MB |     670–715 MB |

On macOS, the memory that mimalloc kept was about 750–850 MB of a site with 2,200 pages, about 40%
of the build's peak.

The cost is that the HTML waits 0.5–1 s longer for the bundles, because the child loads the config
and the plugins again. The total build time stayed the same.

What runs where:

- **The main process** runs `onCreateWebpackConfig` and `onCreateBabelConfig`, one stage after the
  other, because plugins may use what they set up in `onPreInit`. It sends their results to the
  child, with the pages, components, and static query results. When Babel settings hold code, the
  child runs `onCreateBabelConfig` itself.
- **The child** loads the config and plugins and runs `onPluginInit`, like a query worker. Before
  and after it, the child applies the plain data of the main process's plugin options in place, e.g.
  what `onPreBootstrap` computed. Then it runs `onCreateViteConfig` and the builds, because Vite
  configs and plugins are code and can't be sent. It has no nodes. Its plugin cache writes are
  logged under the main process's run.

## What query workers keep

**Before the bundles are built,** query workers only run page queries, and keep the results for
rendering: up to a quarter of their heap limit, or until 60% of their heap is in use. Then they
wait. Pages whose query result is still valid wait for the bundles in the main thread.

**Batches.** The first query batches are small, and later ones follow the size of the results. A
worker runs at most 8 page queries of a batch at a time. Pages are rendered in chunks of at most 64
pages or 8 million characters of page data, one at a time, and each is written before the next one
renders. See [Decision: writing the pages](decisions-writing-pages.md).

**Dropping caches.** A worker whose live heap fills 70% of its budget drops its caches (query
engine, plugin caches, decoded nodes) and collects garbage, at most every 8 batches. It does so less
often when that doesn't help, see [Garbage collection in query
workers](#garbage-collection-in-query-workers).

**A thread for rendering.** A worker whose heap holds 512 MB or more of node data, beside the
results it keeps, renders its pages in a thread of its own. That thread holds the SSR bundle and one
batch of pages (about 55 MB), so the garbage of rendering is not collected in the heap that holds
the node data. Its heap limit is what the worker's heap leaves of the worker's limit, at least 256
MB. When it runs out of memory, the worker is replaced like one that ran out of memory itself. When
it can't be started, the worker renders itself. (Node only.)

**Caches are bounded by bytes,** not only by entries, so large nodes such as rich text don't
multiply them:

| Cache                                                              | Per query worker |   Main thread |
| ------------------------------------------------------------------ | ---------------: | ------------: |
| Decoded nodes, by their encoded size (`cacheBytes` of both stores) |            64 MB |        256 MB |
| Decoded plugin cache values, per cache                             |            32 MB |        128 MB |
| Cached query results                                               |    4 million ids | 4 million ids |

The main thread drops its decoded nodes and plugin cache values before the query workers start.

**Copies of strings.** msgpackr decodes a node's short strings as slices of one string of up to
6,000 characters. Keeping one id or date of a node would keep all of it. So structures that outlive
their nodes (views of filter and sort values, indexes, slim nodes) keep copies of the strings: a few
dozen bytes instead of 1.5–6 KB per node and view set.

**Slim nodes** leave out every top-level field of 2 KB or more, such as long strings, rich text, or
lists of images. In query workers they may take a tenth of the heap (128–512 MB;
`GOATLY_SLIM_NODES_MB` sets it). A type without slim nodes is decoded whole for each of its view
sets and indexes.

## Render workers

When the main thread ran the page queries (because few changed, or parallel query running is off)
and 150 pages or more are rendered, render workers render them. As many start as fit at 256 MB each
beside 1 GB for the main thread, and at most one per batch of 32 pages. This is planned once, when
rendering starts.

If more would fit were all the memory of the build's process free, the main thread first gives back
what rendering doesn't read: the decoded nodes, slim nodes, and plugin cache values it keeps for
reuse, and its garbage. Then it plans with the memory that is free. The views, indexes, and results
that the query engine built stay, because a query that runs again (e.g. in `onPostBuild`) takes
longer to build them anew than their memory gains. With memory to spare, nothing is released or
collected.

## The cost of garbage collection

A build allocates far more than it keeps: a few hundred KB per page for the nodes its queries
decode, their results, and the HTML. What costs time is not the allocation, but what is alive when
V8 collects. A scavenge copies what survives in the young generation. What survives two of them
moves to the old generation, and there only a collection of the whole heap frees it.

Five changes lowered that cost. In a cold build of the 98,862 pages of the [GraphQL benchmark
site](benchmarks.md#data-from-a-graphql-api):

|                                                          | Before | After |
| -------------------------------------------------------- | -----: | ----: |
| CPU time of V8's helper threads (mostly the collector's) |   55 s |  20 s |
| CPU time of the three query workers                      |  102 s |  69 s |
| The step "run page queries and build static HTML"        |   47 s |  27 s |

What a build gains depends on its queries and on the memory it finds. The GraphQL site builds 30%
faster as a whole, with 26% less peak memory. The REST site, whose `@link` fields never tracked
inline objects, builds 12% faster with more memory (1.5 instead of 1.2 GB, of 13 GB free). Bun gains
from what is not a setting of V8 (the tracking, the cache, and the files): the step of the two
GraphQL sites is 15–17% faster.

The changes, by what they save:

### 1. Inline objects are tracked only when a lookup can concern them

`nodeModel.findRootNodeAncestor(object)` finds the node that an object belongs to, e.g. a
`frontmatter`, in a map of the objects of every node that was handed to a resolver. Gatsby walks
each node when it hands it out. goatly did so whenever a resolver of the schema could look up a
root. Every resolver of a plugin or the site can, so every site with `createResolvers`, or with a
source plugin built with gatsby-graphql-source-toolkit, paid for it. On the benchmark site this was
a fifth of the queries' time and 40% of what they allocated, and none of its resolvers ever looks up
a root.

Now a node is walked only when a lookup can concern it:

- **goatly's own resolvers** (`@fileByRelativePath`, and `@link`, `@dateformat`, and `@proxy` with
  `fromNode`) ask about their source. The node types that hold such a field in an inline object,
  e.g. `MarkdownRemark` for `frontmatter.image: File @fileByRelativePath`, are walked when they are
  handed out. The query executor does so only in queries that select such a field.
- **Resolvers of plugins and the site** may ask about any object, but few ever do. The node model of
  a query remembers the nodes handed out instead (up to 256; beyond that, the oldest are walked).
  The first `findRootNodeAncestor` that the map can't answer walks them, so a lookup finds the
  objects of every node its query was given. From then on the process walks every node when it hands
  it out, as before.
- **`nodeModel.trackInlineObjectsInRootNode(node)`** walks the node at once, as in Gatsby.

There is one exception to what a lookup finds: an object that a resolver took from a node in an
_earlier_ query and kept without the node, when it asks for its root before any other lookup of the
process went unanswered. Gatsby finds the root. goatly returns `null` for that one lookup, and finds
it for nodes handed out from then on. A plugin that keeps objects of nodes across queries should
call `nodeModel.trackInlineObjectsInRootNode(node)` for them, or keep the nodes.

### 2. The young generation follows the memory

V8's default is 48 MB (three semi-spaces of 16 MB). With a few hundred KB allocated per page, that
is a scavenge every 30 pages or so, and what a page holds while it renders survives two of them.

| A worker's share of the free memory | Young generation | Effect on the page query and HTML step                             |
| ----------------------------------- | ---------------: | ------------------------------------------------------------------ |
| 2 GB or more                        |           192 MB | 7–10% less time and CPU time, for 65–100 MB more memory per worker |
| 1 GB                                |            96 MB | 4–6% less, for 15–45 MB                                            |
| less                                |            48 MB | V8's default                                                       |

(Measured with the 21,252 pages of the REST site and the 30,000 of the GraphQL site.) A worker with
fewer than 2,000 pages to build keeps V8's default, because it is done before a larger one pays.
`GOATLY_WORKER_YOUNG_MB=<MB>` sets it (`0`: V8's default). A `--max-semi-space-size` that you pass
to Node applies to every thread instead.

### 3. Heap growth follows the memory

`--heap-growing-percent=50` keeps a heap within 1.5 times its live size. V8 then collects the old
generation of a query worker (50–100 MB live) every 25–50 MB that it promotes.

While the free memory is plentiful, builds set 100% instead. This saves 4% of the time and 5–7% of
the CPU time for 50–180 MB more memory, on the same two sites.

| Setting | When                                                                                                                                                   |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 100%    | The free memory is at least 4 times what the build uses itself, and at least 2 GB.                                                                     |
| 50%     | The free memory falls below 3 times what the build uses (or 1.5 GB), or, at once, when the memory governor of the query workers leaves its green zone. |

Every build looks at the memory once a second for as long as it runs: also one whose pages the main
thread builds, one with `GOATLY_WORKERS`, and while render workers run. (The page queries of the
main thread keep the event loop from its timers, so they ask for that look themselves.) V8 reads the
setting whenever it computes a heap's next limit, so a change reaches every running thread with its
next collection of the old generation. `GOATLY_HEAP_GROWING_PERCENT=<percent>` fixes it.

### 4. Query workers don't keep nodes they read once

The logfile store's cache of decoded nodes kept every node that a thread read until thousands of
others pushed it out. That is long enough to be moved to the old generation, where a node that is
read once, such as the node of the page a query runs for, is garbage that only a full collection
frees.

In a query worker, a node is now kept when it is decoded a second time (the author, the category,
the site's settings). A node that is read for the first time stays for the next 32 reads, so the
reads of one query get the same object. The main thread, where nodes are written, keeps what it
reads as before: `createParentChildLink` writes a parent that a plugin read, and may have changed,
from the object in the cache.

### 5. Page files are written from parts

The document is rendered around a placeholder for the page's markup, unless the site has an
`html.js` of its own, which gets the markup. The parts of the HTML and of page-data.json are encoded
one after the other into a buffer that the thread keeps, instead of being joined into a string of
the whole file first. This saves about 5% of what the threads allocated, and a copy of every page
that was large enough to skip the young generation.

## Garbage collection in query workers

A query worker's heap holds what its page queries read: the slim nodes, views, and indexes of the
types they filter and sort, hundreds of MB for a large site. V8 pays for every collection of the old
generation by the live heap. That is about a third of a second per GB when it is forced, and a
worker waits for it.

Each worker has a **heap guard** that decides when to drop the caches. What it does depends on what
the heap fills:

**The heap limit**, where V8 itself would run out of memory. At 70% of the limit in use (15% more
than the last release left, at most 85%) the worker drops its caches, at most every 8 batches while
that frees memory, and at 85% at once. This is the only rule when the budget is the limit or less
than 25% below it (a limit that you set, or the adaptive pool's largest budget), and on Bun, whose
threads have no limit but their budget.

**A budget below the limit**, i.e. a worker's share of the free memory. This is not where a worker
runs out of memory, so the guard keeps its own cost down:

- _It doesn't drop what a worker needs._ When the heap is back at 90% of its size after a release,
  the release dropped what the queries need, and they built it again. From then on the caches stay
  until the heap is 15% above what it came back to, and the next release waits twice as long (16,
  32, 64 batches; 8 again after a release that lasted 64 batches). The worker then stays above its
  budget, up to 70% of its heap limit. It tells the adaptive pool what it needs, which gives it a
  budget for that or retires a worker. In a fixed pool, a worker keeps such caches up to 125% of its
  budget.
- _Forced collections are bounded._ The heap in use includes garbage, and only a collection tells
  how much. The guard takes what V8's own collections leave as the most that is live. It forces one
  only when garbage may be 15% of the budget or a quarter of the live heap, or when a release is
  due, and not while forced collections have taken more than 5% of the worker's time.

**A thread for rendering** keeps the garbage of rendering out of the heap that holds the node data
(see [What query workers keep](#what-query-workers-keep)).

### What the build prints about it

The step's line and its parts tell when garbage collection costs time, without `--verbose`:

```
success run page queries and build static HTML - 110.730s - 8652/8652 78/s - 3 workers, 8652 queries, caches dropped 38 times for memory, 29.702s of forced garbage collection
├─ run page queries - 107.990s (98%) - 8652 queries, 80/s, workers busy 233.699s in total, 114.458s of it collecting garbage
└─ build static HTML for pages - 108.493s (98%) - 8652 pages, 80/s, workers busy 21.961s in total
```

| Part of the line                    | Meaning                                                                                                                                                                                                                                                              |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `caches dropped … times for memory` | The releases of all workers. A number that grows with the pages means that the workers' data doesn't fit their heap limit. Fewer workers (`renderWorkers`, `GOATLY_RENDER_WORKERS`), a higher limit, or more memory help.                                            |
| `…s of forced garbage collection`   | The time of the collections that the heap guards forced, between batches and so not part of the workers' busy times. Shown from 1 s.                                                                                                                                 |
| `…s of it collecting garbage`       | The time that V8's own collections paused the workers. Shown from 10% of their busy time (and 1 s).                                                                                                                                                                  |
| `…s of it on a CPU`                 | The workers' CPU time. Shown when it is less than 60% of their busy time. The rest of the time they waited: for a CPU (more threads than CPUs, a CPU quota), for the disk, or for work done elsewhere (jobs in the main thread, a plugin's native code or requests). |

### Measurements

The 8,652 pages of the API benchmark site with 400,000 more nodes that every page query sorts, with
room for the slim nodes of the page queries (`GOATLY_SLIM_NODES_MB=1024`: a live heap of 750–870 MB
per worker), with 3 workers on 4 cores and Node 22.23. "Before" is a guard that dropped caches every
8 batches. The step "run page queries and build static HTML":

| Workers' heap budget                            | Before                           | Now                  |
| ----------------------------------------------- | -------------------------------- | -------------------- |
| 2.6 GB (16 GB of memory free)                   | 17.4–19.1 s                      | 17.9–19.8 s          |
| 910 MB, a fixed pool (`GOATLY_WORKERS=3`)       | 110.7 s, caches dropped 38 times | 24.6–27.8 s, 3 times |
| 910 MB, the adaptive pool                       | 131.7 s, 53 times                | 24.7–25.2 s, 3 times |
| heap limit 900 MB (`GOATLY_WORKER_HEAP_MB=900`) | 63.2–79.8 s, 23–24 times         | 74.5 s, 23 times     |

(A range is of 2 or 3 runs, which differ by 1–2 s on this machine. A single number is one run.)

- **Memory.** With the 910 MB budgets the build peaked at 4.4–4.5 GB instead of 3.3–3.4 GB, because
  what the workers need was in memory all the time, not only between two releases. (Without a tight
  budget: 4.2–4.5 GB.)
- **The last row** is the heap limit itself, where nothing changed. A higher limit, or fewer
  workers, is what helps there.
- **Rendering in a thread of its own** took 2.0 instead of 2.5 ms a page with these heaps (17.3 s
  instead of 21.9 s of the workers' time for the 8,652 pages). With heaps of 220 MB it was slower
  (2.4 instead of 2.1 ms a page), which is why only workers with large heaps do it.
- **V8's default heap growth** (`GOATLY_HEAP_GROWING_PERCENT=0`) made the tight budgets much slower
  before (294 s instead of 110.7 s), because more garbage between two collections fills a budget
  sooner. With this guard it is the faster setting where memory allows it: 16.6 s with the 2.6 GB
  budgets and 24.5 s with the 910 MB ones, for 0.5–0.7 GB more peak memory (4.9 and 5.1 GB). Builds
  keep limiting the growth by default, because a large site's main thread and workers would
  otherwise grow to several times their live size before V8 collects.

## Bun

JavaScriptCore, the engine of Bun, has no heap limit per thread, and Bun ignores the
`resourceLimits` of worker threads. So on Bun:

- **Budgets replace limits.** A query worker measures its heap against its budget. It waits for the
  bundles and drops its caches at the same shares of the budget as of a heap limit on Node. The
  adaptive pool sets budgets as on Node, up to `GOATLY_WORKER_HEAP_MB=<MB>` or
  `GOATLY_HEAP_LIMIT=<MB>` (else up to 4 GB). A fixed pool's budget is one of those, or an equal
  share of the free memory. V8's flags in `NODE_OPTIONS` don't apply.
- **Nothing stops a heap from growing beyond its budget,** and no worker runs out of memory on its
  own. The adaptive pool stops workers before the system has no memory left. When it runs out
  anyway, the kernel kills the whole build, or another process. Fewer worker threads
  (`renderWorkers`) need less memory.
- **A small budget lowers the peak memory.** With `GOATLY_WORKER_HEAP_MB=150` the 20k-post benchmark
  peaked at 1.3 GB instead of 1.6 GB (−17%), and took about 4% longer (within the variation between
  runs). With 256 MB it used 3% less memory.
- **JavaScriptCore's heap growth is kept.** Heaps grow to about twice their live size before a full
  collection, and to about 3× on machines with 16 GiB of memory or more. Limiting it costs more time
  than it saves memory: with `BUN_JSC_smallHeapGrowthFactor=1.5` (read when Bun starts) the
  benchmark built 11% slower with 3–8% less peak memory. `GOATLY_HEAP_GROWING_PERCENT` and
  `GOATLY_WORKER_YOUNG_MB` are for Node.
