# little-gatsby

A Gatsby-compatible static site generator built on **Vite 8 (Rolldown)**, **oxc** and **React 18 or 19**.

little-gatsby implements Gatsby 5's **Node, SSR and Browser APIs with the same method signatures** (the
lifecycle, actions, node helpers, GraphQL data layer, `gatsby` exports, page creator and File System
Route API, Head API, `<Script>`, `gatsby/graphql`, reporter …). Existing sites and unmodified npm
Gatsby plugins (`gatsby-source-filesystem`, `gatsby-transformer-remark`, `gatsby-plugin-sitemap`, …) run
on it.

It only produces static sites (SSG). In development the requested page is server-rendered
through Vite and hydrated.

Pages render with react-dom 18 or 19. [TanStack Redact](https://github.com/TanStack/redact) can render
them instead, opt-in and experimental, with
[`little-gatsby-redact`](packages/little-gatsby-redact): smaller browser bundles and faster hydration.

```bash
# in an existing Gatsby site: install little-gatsby under the name "gatsby"
npm pkg set 'overrides.gatsby=$gatsby'   # for the Gatsby plugins' peer dependency (see Setup)
npm install gatsby@npm:little-gatsby react@19 react-dom@19   # or react@18 react-dom@18
npx gatsby develop        # or: gatsby build / gatsby serve / gatsby clean
```

## What is different from Gatsby

|                                 | Gatsby 5                                                                                                                                                                     | little-gatsby                                                                                                                                                                                                                                               |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bundler                         | webpack (+ Babel)                                                                                                                                                            | Vite 8 / Rolldown, oxc transforms, **no Babel, no webpack**                                                                                                                                                                                                 |
| `gatsby-config` / `gatsby-node` | CommonJS; TS/ESM only via workarounds (`.mjs`, compiled TS)                                                                                                                  | **TypeScript and ESM first-class** (`.ts`, `.mts`, `.tsx`, `.mjs`, `.js`, `.cjs`), incl. enums, extensionless imports, `__dirname`/`import.meta.dirname`                                                                                                    |
| Plugins written in TypeScript   | Plugin's `gatsby-*` files must be published as compiled JS: plugin loader only looks for `.js`/`.mjs`/`.cjs`                                                                 | **Loaded from TypeScript sources**, also from npm (`node_modules`): `gatsby-config.ts`, `gatsby-node.ts`, `gatsby-ssr.tsx`, `gatsby-browser.ts`, `gatsby-worker.ts`, `.tsx` templates and JSX in `.js` files, in `build` and `develop`                      |
| Runtime                         | Node.js (Bun only by running Node)                                                                                                                                           | **Node.js 22 (≥ 22.22.3), 24 (≥ 24.11.1) or newer and Bun (tested with 1.4) natively** (`bun --bun gatsby build`)                                                                                                                                           |
| Node storage                    | LMDB (hard-coded)                                                                                                                                                            | **Pluggable `datastore`**: by default an append-only file read through the OS page cache; memory and SQLite stores                                                                                                                                          |
| Plugin cache                    | LMDB                                                                                                                                                                         | Built-in SQLite (`node:sqlite` / `bun:sqlite`), shared by all workers, with no native deps                                                                                                                                                                  |
| CSS                             | CSS Modules, PostCSS, … built in                                                                                                                                             | Whatever Vite does (CSS Modules via `*.module.css`, PostCSS, Sass if installed). Nothing is forced.                                                                                                                                                         |
| Dev server                      | webpack-dev-server; DEV_SSR renders a **different tree** than the client, so `React.useId()` mismatches                                                                      | Vite with HMR and React Fast Refresh. Dev SSR and hydration render the **same component tree**, so `useId` matches and there are no hydration warnings                                                                                                      |
| Data changes in develop         | websocket refresh                                                                                                                                                            | Schema/pages/queries recomputed and pushed over Vite HMR; the page updates **without reload**                                                                                                                                                               |
| React                           | 18; React 19 via workarounds (`createElement` patching for `Head`)                                                                                                           | **18 and 19**. React 19: `Head` renders in the React tree and React hoists it into `<head>`. React 18: rendered separately on the server and synced into `<head>` in the browser, like Gatsby 5                                                             |
| Browsers                        | browserslist + polyfills                                                                                                                                                     | Modern browsers only (Vite's `baseline-widely-available`), ES modules, `modulepreload`                                                                                                                                                                      |
| Rebuilds                        | incremental queries (page dependency tracking), HTML of changed pages                                                                                                        | The same: incremental query running and incremental HTML. With nothing to do, no worker threads are started                                                                                                                                                 |
| `<Script>`                      | `post-hydrate`, `idle`, `off-main-thread` (Partytown)                                                                                                                        | `post-hydrate` and `idle`. No Partytown: `off-main-thread` scripts run on the main thread like `idle`                                                                                                                                                       |
| `<Link>` prefetching            | Visible links (page-data, JS/CSS) and the whole page on `mouseenter`, right away; nothing on keyboard focus or touch; turned off only by a plugin (`disableCorePrefetching`) | The same by default, plus focus and press (touch screens), and hover after 50 ms. **`prefetch: "viewport" \| "intent" \| false`** in gatsby-config and as a `<Link>` prop; the page-data request of a page whose last link scrolls out of view is cancelled |
| `<Link>` customization          | Only by wrapping it; `getProps` replaces `activeClassName`; links of plugins and themes can't be changed                                                                     | **`as` prop**, headless **`useLink()`** hook, **`<LinkProvider>`** for site-wide defaults or a replacement of every `<Link>` (see [Customizing `Link`](#customizing-link))                                                                                  |
| GraphQL types                   | `graphqlTypegen` (opt-in): GraphQL Code Generator writes `Queries.*` types, which have to be used by name                                                                    | **gql.tada built in**: TypeScript infers the result of `graphql(\`...\`)`queries from the site's schema, and tags get`QueryResult<"Name">`                                                                                                                  |
| 404 pages                       | One: `src/pages/404` (`/404.html`) for every unknown URL                                                                                                                     | **One per site section** (e.g. per language) with `notFoundPages`, in `develop`, `serve`, the build output and client-side navigation; without it, Gatsby's single 404 page                                                                                 |

## Performance

Benchmark: 20,000 Markdown posts with `gatsby-source-filesystem` and `gatsby-transformer-remark`. That
makes 21,022 pages: posts, 1,001 paginated list pages, 20 tag pages and 404. Each page has a page
query, `Head` and a layout with `useStaticQuery`. The site is in [`examples/benchmark`](examples/benchmark).
All builds use identical site files and content on 4-core / 15 GB Linux machines: Gatsby 5.16.1
(React 18) on Node 22.23, and little-gatsby (React 19) with its default logfile datastore on Node
22.23 and on Bun 1.4.4 (`bun --bun gatsby build`). little-gatsby's numbers are the median of 3 runs
with `.cache` and `public` on a tmpfs, measured later than Gatsby's on another machine of the same
type, so small differences between the columns are within noise:

| 21,022 pages                                       | Gatsby 5.16.1 |    little-gatsby on Node |     little-gatsby on Bun |
| -------------------------------------------------- | ------------: | -----------------------: | -----------------------: |
| **Cold build** (no `.cache`, `public`)             |   **125.2 s** | **59.3 s** (2.1× faster) | **44.4 s** (2.8× faster) |
| **Warm build**, nothing changed                    |    **23.6 s** |  **4.3 s** (5.4× faster) |  **3.8 s** (6.2× faster) |
| **Warm build**, one post edited                    |    **31.0 s** |  **7.7 s** (4.0× faster) |  **6.0 s** (5.1× faster) |
| **Warm build**, post template edited (code change) |    **34.1 s** | **10.7 s** (3.2× faster) |  **7.0 s** (4.9× faster) |

Peak memory of the whole process tree (all processes and worker threads), in MB:

|                      | Gatsby PSS | Gatsby anon | Node PSS | Node anon | Bun PSS | Bun anon |
| -------------------- | ---------: | ----------: | -------: | --------: | ------: | -------: |
| Cold build           |      4,245 |       3,771 |    1,057 |     1,020 |   1,592 |    1,526 |
| Nothing changed      |      2,136 |       1,371 |      511 |       477 |     580 |      528 |
| One post edited      |      3,183 |       1,968 |      654 |       620 |     912 |      861 |
| Post template edited |      2,613 |       1,561 |      628 |       593 |     679 |      617 |

- **PSS** (proportional set size) splits shared pages between the processes that share them. It is the
  fairest total for Gatsby, which runs 4–5 processes and memory-maps its LMDB stores. Plain RSS
  double counts those pages: 6,382 MB for Gatsby's cold build vs 1,092 MB for little-gatsby on Node,
  which is a single process with worker threads.
- **anon** is anonymous memory (heap, stacks): RSS minus memory-mapped files.
- Incremental builds re-run the same queries as Gatsby: editing one post re-runs **1,021** queries in both
  (the post, plus the list and tag pages that depend on all `MarkdownRemark` nodes). Both write only that one
  page's HTML, because the other results did not change.
- The template edit makes little-gatsby re-render all pages from their existing page-data, with no queries.
  Gatsby re-renders only the 20,000 pages that use the template (it stitches script tags into existing
  HTML); little-gatsby is still faster.

Where the time goes (cold build):

| Phase                         |                     Gatsby |                      little-gatsby on Node | little-gatsby on Bun |
| ----------------------------- | -------------------------: | -----------------------------------------: | -------------------: |
| Source & transform nodes      |                     19.1 s |                                      7.2 s |                4.5 s |
| JS + HTML renderer bundles    |    16.3 s (webpack, Babel) | 0.8 s (Rolldown, in parallel with queries) |                0.8 s |
| Page queries + page-data/HTML | 60.9 s + 9.3 s (3 workers) |              49.5 s (3 workers, pipelined) |               37.2 s |

Notes:

- All runs use `gatsby-source-filesystem`'s `fastHash: true` (`FAST_HASH=1`).
  With the default config, Gatsby got stuck while sourcing the 20k files: `gatsby-core-utils` starts
  one hash-wasm instance per file, which exhausts the process's memory mappings (it was still
  sourcing after 15 minutes with 125 TB of reserved virtual memory). little-gatsby replaces that module
  with native `node:crypto` (identical digests) and builds the default config cold in about 54 s.
- Page query time is mostly `gatsby-transformer-remark` parsing Markdown (micromark), about 60% of CPU.
  little-gatsby's query engine plus graphql-js account for about 3%.
- Reproduce: `cd examples/benchmark && node generate.mjs 20000 && FAST_HASH=1 pnpm build`.
  `node measure.mjs [--json out.json] -- <command>` reports wall time and peak RSS/PSS/anonymous memory
  of a command and all of its child processes. It samples `/proc` every 100 ms and works on Linux only.
  The little-gatsby numbers above come from `cd examples/benchmark-api && node bench.mjs --posts 20000 --runs 3 --sites markdown,api,api-delta`
  (and `--runtime bun`), which runs these four builds through `measure.mjs` (the Markdown site's
  columns of its tables), Gatsby's from `node measure.mjs -- node node_modules/gatsby/cli.js build`
  on a quiet machine.

### Large sites (100k+ pages)

The same benchmark site with 100,000 posts (105,022 pages, 300k nodes) and each datastore: a cold
build, a warm build with nothing changed and a build with one post edited, with Node 22.23 and 3
query workers, on the machine of the 20k builds above (`.cache` and `public` on a tmpfs). Two rounds
in opposite store order; mean wall time and peak PSS of the process tree:

| 100k posts        | Cold build |   Peak PSS | Warm build |   Peak PSS | One post edited |   Peak PSS |
| ----------------- | ---------: | ---------: | ---------: | ---------: | --------------: | ---------: |
| logfile (default) |  **274 s** | **1.8 GB** | **21.3 s** | **1.2 GB** |      **31.4 s** | **1.5 GB** |
| SQLite            |      274 s |     2.2 GB |     24.4 s |     1.5 GB |          38.6 s |     2.1 GB |

- **logfile** (the default) has the lowest peak memory in every build and the fastest warm builds.
  Cold builds took the same mean time with both stores (logfile's two rounds: 260 s and 287 s).
- **SQLite** peaks at 21–38% more PSS than logfile (up to 15% more anonymous memory). Its warm
  builds were 15% slower on average (11–19% per round), its build with one post edited 23% slower
  (22–25% per round).

On Bun 1.4.4 (the same machine, one round), the logfile store:

| 100k posts, Bun 1.4.4 | Cold build | Peak PSS | Warm build | Peak PSS | One post edited | Peak PSS |
| --------------------- | ---------: | -------: | ---------: | -------: | --------------: | -------: |
| logfile (default)     |      198 s |   2.2 GB |     13.9 s |   1.2 GB |          22.4 s |   2.0 GB |

An earlier run with 200,000 posts (210,022 pages, about 600k nodes) and on Bun, before the logfile
store existed (older code, on the same machine type: compare within this table):

| Posts | Datastore | Runtime | Cold build | Peak PSS | Warm build | Peak PSS |
| ----: | --------- | ------- | ---------: | -------: | ---------: | -------: |
|  200k | SQLite    | Node    |      546 s |   3.4 GB |     64.2 s |   2.4 GB |
|  100k | SQLite    | Bun     |      221 s |   3.2 GB |     19.9 s |   1.7 GB |

In a profile of a cold build with the logfile store and 100k posts, the datastore itself took 2.7%
of the CPU time, Markdown about half and the plugin cache (remark's ASTs in `.cache/caches.sqlite`)
9% (7% in a 20k-post profile). The stores keep nodes out of memory and pay with CPU when a query
reads every node of a type (e.g. `createPages` listing every post), because they decode those nodes.

How the stores differ ([Node datastore](#node-datastore) shows how to choose one):

|                   | logfile (default)                                       | [SQLite](packages/little-gatsby-datastore-sqlite)             |
| ----------------- | ------------------------------------------------------- | ------------------------------------------------------------- |
| Nodes live in     | an append-only file, read through the OS page cache     | a SQLite file                                                 |
| Query workers     | load the index, read the same file                      | read the same file                                            |
| Warm build start  | reads the index                                         | reads the index columns of every row (321 MB with 100k posts) |
| Heap per thread   | an index of about 0.3 KB per node                       | an index of about 0.3 KB per node                             |
| Native dependency | none required (msgpackr's prebuilt decoder is optional) | – (built-in SQLite)                                           |

Memory at these sizes:

- The CLI raises the main thread's V8 heap limit (about 2 GB by default) to 75% of the machine's
  memory. `LITTLE_GATSBY_HEAP_LIMIT=<MB>` sets it, `off` keeps Node's default.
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
    starts, up to the configured number (`renderWorkers`, `LITTLE_GATSBY_RENDER_WORKERS`, or the
    cores − 1). A worker stopped soon after it started makes the next one wait longer (20 s up to
    5 min).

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
  `LITTLE_GATSBY_MEMORY_RESERVE_MB=<MB>` sets it), and aims to leave twice that free. The free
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
  `LITTLE_GATSBY_WORKERS=<n>` starts a fixed number of workers instead (for the queries and the
  HTML; fewer, with a warning, when not that many fit at the start): their number and budgets stay
  as they were at the start, and `renderWorkers` / `LITTLE_GATSBY_RENDER_WORKERS` don't apply.

  The 50k-post large profile below with 5 workers in a 6 GB cgroup, while another process took
  3.5 GB at 1 GB/s for 25 s: the fixed pool (`LITTLE_GATSBY_WORKERS=5`) ran the cgroup out of memory (the kernel killed the
  build on Node, the other process on Bun); the adaptive pool built every page (5 → 1 workers, 2
  of them stopped, 1.5 GB peak on Node, 1.8 GB on Bun). With 3.5 GB taken at the start and given
  back after 30 s it started 1 worker and grew to 5 (Bun: 3). On a quiet machine both are the same
  (40.8 s and 44.6 s of page queries, 2.3 GB peak).

- Worker threads (query workers and render workers) get an equal share of the free memory among
  them and the main thread as their heap limit, never less than Node's default (half the memory,
  up to 2 GB; 4 GB with 15 GB of memory or more). A limit is a ceiling, not memory set aside. A
  limit you set for Node (`--max-old-space-size` or `--max-old-space-size-percentage` in
  `NODE_OPTIONS` or the node arguments, or `LITTLE_GATSBY_HEAP_LIMIT=<MB>`) applies to every worker
  too, as in plain Node.
  `LITTLE_GATSBY_WORKER_HEAP_MB=<MB>` sets the workers' limit alone.
- Together these limits can be far more than the free memory (5 workers × 4 GB, or × the 6 GB of a
  `--max-old-space-size=6144`, on a machine with 10 GB free). They are fixed when a worker starts and
  stay its ceiling; the query workers' budgets stay below them (90%; `LITTLE_GATSBY_WORKER_HEAP_MB`
  caps them, too). With a fixed pool a worker's budget is its share of the free memory at the start.
  In a 5 GiB cgroup, 5 workers with a 6 GB limit each built the 50k-post large profile below with
  3.2 GB of peak memory; without budgets the build ran out of memory at 4.8 GB.
- Builds limit V8's heap growth (`LITTLE_GATSBY_HEAP_GROWING_PERCENT`, default 50, `0` for V8's
  default, and then workers get Node's default limit). Without that, V8 lets a heap with a limit of
  2 GB or more grow to about 4× its live size before collecting.
- Until the bundles are built, query workers only run page queries (pages whose query result is
  still valid wait for the bundles in the main thread) and keep the results for rendering: up to a
  quarter of their heap limit, or until 60% of their heap is in use, then they wait. Their first
  query batches are small, later ones follow the size of the results, and pages are rendered in
  chunks of at most 64 pages or 8 million characters of page data.
- A query worker whose heap is 70% full drops its caches (query engine, plugin caches, decoded
  nodes) and collects garbage.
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
  MB; `LITTLE_GATSBY_SLIM_NODES_MB` sets it): a type without slim nodes is decoded whole for each
  of its view sets and indexes.
- A query worker runs at most 8 page queries of a batch at a time, and renders its pages one at a
  time, each written before the next one renders (see [Writing the pages](#writing-the-pages)).
- A worker that runs out of memory is replaced and the pages it held are built again, those it was
  building in smaller batches, the third time alone. The replacement gets twice the heap limit, then
  the main thread's, unless you set one. A page that runs out of memory alone on its third try fails
  the build with an error that names it. When no query worker can be started any more, the main
  thread builds the rest.
- One allocation that doesn't fit (e.g. a huge string) aborts the whole process instead ("FATAL
  ERROR … JavaScript heap out of memory"): raise the limit of the thread that ran out
  (`LITTLE_GATSBY_HEAP_LIMIT` for the main thread, `LITTLE_GATSBY_WORKER_HEAP_MB` for workers), or
  build all pages in the main thread with `renderWorkers: 1` in gatsby-config (or
  `LITTLE_GATSBY_RENDER_WORKERS=1` when gatsby-config doesn't set `renderWorkers`).

On Bun, whose JavaScriptCore has no heap limit per thread (Bun ignores the `resourceLimits` of
worker threads):

- Worker threads get budgets instead: a query worker measures its heap against its budget, so it
  waits for the bundles and drops its caches at the same shares of it as on Node. The adaptive pool
  sets them as on Node, up to `LITTLE_GATSBY_WORKER_HEAP_MB=<MB>` or `LITTLE_GATSBY_HEAP_LIMIT=<MB>`
  (else up to 4 GB); a fixed pool's budget is one of those or an equal share of the free memory.
  V8's flags in `NODE_OPTIONS` don't apply. Nothing stops a heap from growing beyond its budget, and
  no worker runs out of memory on its own: the adaptive pool stops workers before the system has no
  memory left; when it runs out anyway, the kernel kills the whole build (or another process).
  Fewer worker threads (`renderWorkers`) need less memory.
- A small budget lowers the peak memory: with `LITTLE_GATSBY_WORKER_HEAP_MB=150` the 20k-post
  benchmark peaked at 1.3 GB instead of 1.6 GB (−17%) and took about 4% longer (within the
  variation between runs); with 256 MB, 3% less memory.
- JavaScriptCore's heap growth is kept (heaps grow to about twice their live size before a full
  collection, about 3× on machines with 16 GiB of memory or more). Limiting it costs more time than
  it saves memory: with `BUN_JSC_smallHeapGrowthFactor=1.5` (read when Bun starts) the benchmark
  built 11% slower with 3–8% less peak memory. `LITTLE_GATSBY_HEAP_GROWING_PERCENT` is for Node.

The store operations themselves, with 300,009 nodes of this site (Node 22.23,
`node datastores.mjs` in `examples/benchmark`; the median of three runs: single runs of the same
operation varied by up to 70%, so differences under about a third are within noise):

|                                  | logfile |  SQLite |
| -------------------------------- | ------: | ------: |
| Write all nodes + persist        |   4.3 s |   5.1 s |
| Load (warm build start)          |  0.66 s |   1.6 s |
| 100k random `getNode`            |   1.0 s |   2.3 s |
| Scan 100k `MarkdownRemark` nodes |  0.99 s |   1.4 s |
| 3 query workers loaded           |   1.1 s |   2.5 s |
| Heap after load                  | 0.10 GB | 0.08 GB |
| Memory added by 3 workers (RSS)  | 0.50 GB |  1.6 GB |

Both stores encode nodes with the same msgpackr codec with shared record structures, which decodes 2–4× faster than `v8.deserialize` and does not depend on
the runtime. (The cache does: little-gatsby's cache key includes the runtime and its major
version, so a build on Bun after Node.js, or on another Node.js major version, deletes the node
store and the plugin cache.) logfile keeps recently used nodes decoded in a two-generation cache,
SQLite in an LRU cache.

**LMDB** ([lmdb-js](https://github.com/kriszyp/lmdb-js), the store Gatsby uses) was a third
datastore package (`little-gatsby-datastore-lmdb`) and was removed: it was not faster than the
logfile store and needs a native module. In an earlier run of the 100k-post builds above it was 1–8% slower than
logfile on average (344 s cold, 35.9 s warm, 52.5 s with one post edited; within the spread between
rounds) with 0.7–0.8 GB more peak PSS, most of it database pages mapped into the process (its
anonymous memory was within 5% of logfile's). Of the store operations above it was about as fast as
logfile at writes, random reads and scans (within noise) and slower to start query workers (1.5 s),
and its database took 701 MB on disk (logfile: 510 MB).

Engines that were measured and not packaged, in an earlier run with an earlier version of the same
harness and the same nodes (older store code: compare within this table):

|                                  | RocksDB ([rocksdb-js](https://github.com/HarperFast/rocksdb-js)) | SQLite store on [Turso Database](https://github.com/tursodatabase/turso) | SQLite store on [libSQL](https://github.com/tursodatabase/libsql) |
| -------------------------------- | ---------------------------------------------------------------: | -----------------------------------------------------------------------: | ----------------------------------------------------------------: |
| Write all nodes + persist        |                                                            4.1 s |                                                                    143 s |                                                             5.3 s |
| Load (warm build start)          |                                                           0.51 s |                                                                    1.1 s |                                                             1.0 s |
| 100k random `getNode`            |                                                            1.1 s |                                                                    2.4 s |                                                             2.2 s |
| Scan 100k `MarkdownRemark` nodes |                                                            1.1 s |                                                                    1.1 s |                                                             1.0 s |
| 3 query workers loaded           |                                                            1.3 s |                                                                    2.0 s |                                                             2.0 s |
| Memory added by 3 workers (RSS)  |                                                          0.46 GB |                                                                  0.84 GB |                                                            1.4 GB |

- **RocksDB**: Harper's rocksdb-js is the only maintained RocksDB binding with synchronous reads
  (the others are callback or Promise only, unmaintained, or crash on Node 22); it is slower than
  LMDB at writes, random reads, scans and starting query workers, and about as fast to load.
- **Turso Database** and **libSQL** as engines of the SQLite store: both write nodes more slowly
  than the built-in `node:sqlite`, and Turso also reads random nodes more slowly (libSQL scans about
  as fast and reads random nodes at most 14% more slowly; both load 14–27% faster and start query
  workers slightly faster; ranges against the two `node:sqlite` variants of that run). Turso writes
  16× slower in a plain insert test (106 µs instead of 6.6 µs per row), and its MVCC mode only helps
  concurrent writers while making reads slower.
- **LevelDB** (classic-level) and **fjall** read synchronously but only write asynchronously, and
  iterate only asynchronously (classic-level) or not at all (fjall). **libmdbx**: the maintained
  binding (mdbxmou) refuses a second open in the same process, so query workers can't share it
  (lmdbx can, but it is abandoned since 2022 and doesn't load in Bun).
- **DuckDB** takes about 1 ms per point lookup (LMDB: a few µs) and 1.4 GB for the nodes. As an
  index next to a key-value store it would only speed up filtered sorts, which are part of the query
  engine's 4–5% of build CPU time.

Other limits that large sites hit, and what little-gatsby does about them:

- **inotify watches** (`ENOSPC`): `gatsby-source-filesystem` starts a chokidar watcher even in
  `gatsby build`. During builds plugins get a chokidar that only lists files
  (`LITTLE_GATSBY_BUILD_FILE_WATCHERS=true` restores real watchers).
- **Open files** (`EMFILE`): `loadNodeContent` reads at most 256 files at a time, instead of
  `gatsby-transformer-remark` opening all of them at once.
- **Warm builds** with the logfile and SQLite stores don't decode every node. Node changes
  recorded by actions are applied to the previous build's node digests, inference results of
  unchanged node types are reused, unchanged nodes and pages are only touched (the lazy stores
  answer from their digest indexes), and stale nodes are found through the store's indexes.
- Reproduce: in `examples/benchmark`, `node generate.mjs 100000`, then
  `FAST_HASH=1 node measure.mjs -- node ../../packages/little-gatsby/bin/little-gatsby.js build`
  (`DATASTORE=sqlite` for the SQLite store). For the store operations, build the site
  once with its SitePage nodes in the store (`node generate.mjs 2000 &&
  LITTLE_GATSBY_LAZY_SITE_PAGE_NODES=false FAST_HASH=1 pnpm build`) and run
  `node datastores.mjs [--posts N]`.

#### Writing the pages

Every page is two files in directories of their own (`posts/<slug>/index.html` and
`page-data/posts/<slug>/page-data.json`), so a build of 200,000 pages creates 400,000 directories
and files, and a build after a code change writes 200,000 of them again. In a cold build of the
API site below, writing them took more than half of the query workers' time. What the build does
to keep that cheap:

- **Synchronous writes** in the worker that rendered the page. `fs.promises.writeFile` takes
  three trips through libuv's thread pool (open, write, close; `mkdir` a fourth), which all worker
  threads of the process share (4 threads by default). Writing 100,000 pages from 3 threads (2
  files each, 0.5 ms of rendering per page) took 22–32 s instead of 30–39 s, with less kernel
  time (11 s instead of 25 s on the first round). The event loop still turns after every page:
  React schedules a callback per render that holds the page, and without a turn every page
  rendered in the main thread (one worker, e.g. on 2 CPUs) would stay in memory until the end.
- **Files that exist are overwritten in place**: written from the start, and truncated only when
  the new content is shorter. Truncating a file to zero frees its blocks and the write allocates
  new ones, and on ext4 (`auto_da_alloc`) closing such a file starts its writeback at once.
  Rewriting those 100,000 pages took 18 s in place, 36 s truncated, 37 s deleted and created again
  and 39 s via a temporary file and a rename. Which files exist comes from the previous build's
  HTML state (none when `public/` was missing or empty; without a state, every page's when
  `public/` holds the output of a completed build).
- **Output paths without `path.join`**: those of plain page paths (`/a/b/`) are concatenated, and
  the paths of all pages for removing the files of deleted pages are only computed when a page was
  deleted.
- **The worker that renders a page reads its page-data.json** (unchanged query results, e.g.
  after a code change), in parallel and not copied over from the main thread. When the file has no
  result after all, the page's query runs in the main thread.
- **The pending build state** (written before the first page, so the next build doesn't trust the
  files of a build that failed) is written while the query workers start, without copies of the
  previous state's maps.

The API site with the small profile on Node 22.23, without these changes and with them (4-vCPU /
15 GB VMs, ext4; `node bench.mjs --posts <n>`, one run each). The 100k and 200k columns ran on two
VMs (the second one slower): compare within a column.

| Posts (pages)                        | 100k (105,022), full |         delta | 200k (210,022), full |         delta |
| ------------------------------------ | -------------------: | ------------: | -------------------: | ------------: |
| **Cold build**                       |   60.6 → **48.6** s¹ | 45.7 → 30.6 s |   122.7 → **88.0** s | 99.6 → 68.9 s |
| **Warm build**, nothing changed      |      6.5 → **5.5** s |   4.2 → 3.6 s |    19.0 → **16.7** s | 12.3 → 10.6 s |
| **Warm build**, one post edited      |     10.0 → **8.5** s |   7.8 → 6.7 s |    27.0 → **25.0** s | 20.7 → 18.2 s |
| **Warm build**, post template edited |    25.0 → **10.1** s |  23.7 → 8.6 s |    69.2 → **33.5** s | 61.4 → 28.6 s |

¹ The median of 3 cold builds per version, each after emptying the output, `sync` and 30 s for the
disk to settle (on the VM of the 200k runs).

- **Cold builds**: in the page query step (queries, rendering and writing) of the 200k full-sync
  build the 3 workers spent 28–31 s on the queries and 260 s rendering and writing the pages; with
  these changes 161 s, and the step took 70.0 s instead of 101.3 s. In the controlled cold builds
  with 100k posts the step took 39.1–46.2 s instead of 50.5–52.6 s.
- **Code changes**: rendering all pages again from their page-data took 4.6 s instead of 18.8 s
  (105,022 pages) and 15.7 s instead of 50.8 s (210,022).
- **Warm builds** write few or no pages; with one post edited, saving the state at the end took
  1.0 s instead of 2.6 s at 200k posts (the pending state is written while the query workers start).
- Cold builds on this disk varied a lot between runs: they create their files right after the
  files of the builds before were deleted, which the disk may still be freeing (ext4 with
  `discard`), and a build that rewrote all HTML files by truncating them leaves more of that work.
  In `bench.mjs` the second cold build of a run (delta sync) comes right after such a template
  build. Peak memory didn't change beyond the variation between runs.

### Incremental builds in Docker (buildx)

What an incremental build reads and rewrites of the node datastore, with the 305k nodes of a
100k-post build of the benchmark site and one changed node: the store is written once, then loaded
in a new process, one node is changed and the store is persisted. "Changed files" is the size of
the files that changed, which is what a new image layer (overlayfs copy-up) carries.

| Datastore         | On disk | Read at load | Written per incremental build | Changed files (layer diff) |
| ----------------- | ------: | -----------: | ----------------------------: | -------------------------: |
| logfile (default) |  510 MB |        25 MB |                        < 1 MB |                     485 MB |
| SQLite            |  591 MB |       321 MB |                        < 1 MB |                     591 MB |

With BuildKit cache mounts for `.cache` and `public` (`RUN --mount=type=cache,target=/app/.cache
--mount=type=cache,target=/app/public …`, copying `public` out of the mount in the same `RUN`) on a
builder that keeps them, the default logfile store fits best: an incremental build loads only its
25 MB index (then reads the records it needs) and usually writes only the changed records and an
index log entry (all live records and a new index when it compacts the file, and a new index when
the index log gets long), with no required native dependency and the lowest peak PSS. When the
cache has to travel to the next build, each store's single data file changes on every build, so
(almost) the whole store is transferred: 485 MB with the logfile store and 591 MB with SQLite, and
the plugin cache (`.cache/caches.sqlite`, about 1.9 GB with 100k posts before its values were
compressed, about half of that since) on top. The
[`"partitioned"` layout](#cachelayout-partitioned) below avoids that where the transfer works file by
file. Like Gatsby,
little-gatsby discards a `.cache` without `public` (it deletes the nodes and plugin caches): plugins
skip work on cache hits whose results are files in `public`, e.g. remark sub-plugins writing images
and linked files there, so with a mount for `.cache` alone every build is a cold one. A cache
mount's directory always exists, so little-gatsby treats an empty `public` like a missing one:
adding or pruning the `public` mount discards the `.cache` (one cold build).

#### `cacheLayout: "partitioned"`

The `"partitioned"` layout lays `.cache` out for caches that travel between builds file by file: an
incremental build writes what changed into new files and rewrites only small manifests. Files of
earlier builds are only read, and deleted when they are merged or compacted.

```ts
// gatsby-config.ts
export default { cacheLayout: "partitioned" } // or LITTLE_GATSBY_CACHE_LAYOUT=partitioned
```

```bash
gatsby build --docker   # the same for one build
```

`gatsby build --docker` takes precedence over the environment variable, which takes precedence over
the option. Changing the layout starts with an empty cache (one cold build).

How `.cache` gets to the next build decides which layout fits:

| How `.cache` travels                                                                                                               | Layout          | What is transferred                                         |
| ---------------------------------------------------------------------------------------------------------------------------------- | --------------- | ----------------------------------------------------------- |
| BuildKit cache mounts (`.cache` and `public`) on a builder that keeps them                                                         | `"single"`      | nothing: the files stay on the builder                      |
| File-level sync: rsync, rclone, `aws s3 sync`, restic, borg                                                                        | `"partitioned"` | about what the build changed                                |
| Each build stacked on the previous image (`FROM <previous image>`, then `RUN gatsby build`)                                        | `"partitioned"` | each build's layer holds about what it changed              |
| `COPY --from=<previous image> /app/.cache`, a cache mount exported as an archive, `actions/cache`, `--cache-to type=registry\|gha` | either          | all of `.cache`: a copy, an archive or a layer of all of it |

BuildKit's registry and GitHub Actions caches (`--cache-to type=registry|gha`) reuse a layer only when
its inputs did not change, and the sources of a site do, so the layer of `gatsby build` is built
again each time, without the cache: they don't carry `.cache` to the next build in either layout.

Stacked images keep every file a build replaced in the layers below it: the image grows by each
build's layer and Docker allows about 125 layers. Squash it from time to time, e.g. every 50
builds or when the image gets twice as large as `.cache` and `public` (`du -sb .cache public`): build
from the base image again and copy `.cache` and `public` of the last image in one `COPY --from`.

What incremental builds of the benchmark site change in `.cache`, measured as image layers (each
build runs in an overlayfs mount stacked on the earlier builds, with
[`cache-diff.mjs`](examples/benchmark/cache-diff.mjs) `--overlay`). A body edit appends to a post, a
title edit also changes the list and tag pages that show it:

| Per build, `.cache` layer                  | 3,000 posts: `"single"` | `"partitioned"` | 20,000 posts: `"single"` | `"partitioned"` |
| ------------------------------------------ | ----------------------: | --------------: | -----------------------: | --------------: |
| Nothing changed                            |                 57.1 MB |         0.03 MB |                   348 MB |         0.07 MB |
| One post's body edited (mean)              |                 57.1 MB |         0.14 MB |                   348 MB |         0.31 MB |
| One post's title edited (mean)             |                 57.1 MB |         0.17 MB |                   348 MB |         0.42 MB |
| Stack after a cold build and 11 / 7 builds |                  686 MB |           49 MB |                  2.78 GB |          320 MB |
| `.cache` after the last build              |                 57.8 MB |         47.9 MB |                   352 MB |          318 MB |

In the `"single"` layout every layer holds the whole `.cache`: SQLite opens `caches.sqlite` for
writing on every build, and overlayfs copies a file into the layer when it is opened for writing,
even if nothing is written to it. A file-level sync of the `"single"` layout transfers less (about 22
MB per edit at 3,000 posts), as it compares sizes and times. In the `"partitioned"` layout both are
the same. `node cache-diff.mjs [--posts N] [--edits N] [--edit post,title,tag,date] [--overlay]` in
`examples/benchmark` measures them (`--overlay`: Linux, as root). Build times were about the same in
both layouts.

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

The [SQLite datastore](packages/little-gatsby-datastore-sqlite) keeps its nodes in one database file
in either layout: use the default logfile store with `"partitioned"`.

### Data from an API

The same 20,000 posts, sourced from a JSON REST API instead of Markdown files:
[`examples/benchmark-api`](examples/benchmark-api). A local mock API (`api-server.mjs`) serves the
posts like a headless CMS: 100 per request, with the body as HTML and an `excerpt` and `readingTime`.
`sourceNodes` fetches them (8 requests at a time) and creates `Post` nodes with an explicit schema
(`@dontInfer`). Templates, layout and pages are the same as in the Markdown site, and every page
renders the same HTML. The site sources in one of two ways:

- **full sync** (`API_SYNC=full`, the default): every build fetches all posts, like the `sourceNodes` in
  Gatsby's "sourcing from an API" docs. Nodes with an unchanged `contentDigest` are only touched.
- **delta sync** (`API_SYNC=delta`): warm builds fetch only the posts changed since the last sync,
  plus the list of ids to delete removed posts, like the delta syncs of CMS source plugins. The other
  nodes are kept with `enableStatefulSourceNodes`.

Both sites measured one after the other with the default logfile store, median of 3 runs, on the
machine of little-gatsby's numbers above (the Markdown columns are the same runs):

| 21,022 pages                         | Markdown, Node | API full, Node | API delta, Node | Markdown, Bun | API full, Bun | API delta, Bun |
| ------------------------------------ | -------------: | -------------: | --------------: | ------------: | ------------: | -------------: |
| **Cold build**                       |     **59.3 s** |     **11.7 s** |      **11.8 s** |    **44.4 s** |     **8.4 s** |      **8.0 s** |
| **Warm build**, nothing changed      |          4.3 s |          3.0 s |           2.2 s |         3.8 s |         2.4 s |          1.8 s |
| **Warm build**, one post edited      |          7.7 s |          3.1 s |           2.6 s |         6.0 s |         2.6 s |          2.4 s |
| **Warm build**, post template edited |         10.7 s |          8.9 s |           8.4 s |         7.0 s |         5.9 s |          5.4 s |
| Peak PSS, cold build                 |       1,057 MB |         688 MB |          696 MB |      1,592 MB |        873 MB |         897 MB |
| Peak PSS, nothing changed            |         511 MB |         438 MB |          431 MB |        580 MB |        489 MB |         471 MB |

| Cold build, Node / Bun        |        Markdown | API, full sync |
| ----------------------------- | --------------: | -------------: |
| Source & transform nodes      |   7.2 s / 4.5 s |  1.0 s / 0.8 s |
| Page queries + page-data/HTML | 49.5 s / 37.2 s |  9.2 s / 6.3 s |

- **Cold builds are 5.1× (Node) to 5.3× (Bun) faster with the API.** The Markdown site spends its
  page-query time in `gatsby-transformer-remark`, which parses the Markdown and computes `html`,
  `excerpt` and `timeToRead` while the queries run. The API delivers all three. Sourcing is faster
  too: 200 requests of 100 posts and 20,000 nodes, instead of reading 20,000 files into 40,000 nodes
  (`File` and `MarkdownRemark`) with inferred frontmatter types.
- **Warm builds**: sourcing takes 1.6 s on Node in the Markdown site (it lists and stats all 20,000
  files and touches their nodes), 0.8 s with a full sync (it downloads and hashes every post, 42 MB
  of JSON) and 0.1 s with a delta sync (two requests).
- Editing one post re-runs the same **1,021** queries in all three (the post, the list and the tag
  pages). Editing the template re-renders all pages from their page-data, with no queries.
- Peak memory of cold builds is 35% lower on Node and 45% lower on Bun: half the nodes, and no
  Markdown processing in the query workers.
- Measurement setup: the API server runs in its own process, outside the measured process tree, on
  localhost. `.cache` and `public` of both sites were on a tmpfs. (On the machine's disk, cold
  builds got slower with every run, the API site's on Node 11.3 s → 15.1 s → 19.0 s; on another VM,
  creating the same 42,000 files got slower with every round, 2.6 s → 14.8 s over 7 rounds. It hits
  the API site hardest because writing files is most of its build.)
- Reproduce: `cd examples/benchmark-api && node bench.mjs --posts 20000 --runs 3 --sites markdown,api,api-delta`
  (add `--runtime bun` for Bun, `--datastore sqlite` for the SQLite store; without `--sites` it
  benchmarks the two API sites only). It generates the posts for both sites, starts the API, runs the four builds per site through
  `measure.mjs`, undoes its edits, and prints these tables.

#### Bigger pages: the large profile

CMS entries are often much bigger than these posts, and they reference each other. With
`--profile large`, every post has 20 extra sections (about 33 KB of HTML instead of 2 KB), an
author, 1–2 categories, up to 6 related posts, 8 images and SEO fields. The 200 authors and 30
categories are API collections of their own, and posts reference them by node id with `@link`, like
CMS source plugins create them. Post pages render the byline, images and related posts (title,
excerpt, date and author of each), list pages show each post's author, and there are author and
category pages (posts filtered by a linked field). One run of each profile on Node with the default
logfile store, 20,000 posts, on the machine of the 11.7 s cold build above (`.cache` and `public` on a tmpfs):

|                                      | Small, full | Small, delta | Large, full | Large, delta |
| ------------------------------------ | ----------: | -----------: | ----------: | -----------: |
| Pages                                |      21,022 |       21,022 |      21,252 |       21,252 |
| JSON a full sync downloads           |       44 MB |        44 MB |      710 MB |       710 MB |
| HTML / page-data per post page       | 3 KB / 2 KB |  3 KB / 2 KB |  38 / 36 KB |   38 / 36 KB |
| `public` (HTML + page-data)          |      125 MB |       125 MB |    1,549 MB |     1,549 MB |
| **Cold build**                       |  **11.9 s** |   **12.1 s** |  **28.3 s** |   **28.8 s** |
| **Warm build**, nothing changed      |       2.7 s |        2.5 s |       9.3 s |        2.9 s |
| **Warm build**, one post edited      |       3.8 s |        2.7 s |       9.7 s |        4.1 s |
| **Warm build**, one author edited    |           – |            – |      11.3 s |        4.9 s |
| **Warm build**, post template edited |       9.1 s |        8.6 s |      21.2 s |       14.9 s |
| Sourcing, warm builds                |       0.7 s |        0.1 s |   5.9–6.4 s |        0.1 s |
| Peak PSS, cold build                 |      685 MB |       699 MB |    1,474 MB |     1,462 MB |
| Peak PSS, nothing changed            |      438 MB |       433 MB |      493 MB |       499 MB |

- **Post pages 13–18× bigger build about 2.4× slower cold** (worker query rate 2,200/s → 1,100/s):
  the page-data of a post page holds its 33 KB body, and each related post adds a node to read and
  resolve.
- **Delta sync matters more with big entries**: a full sync downloads and hashes 710 MB on every
  build (about 6 s), a delta sync two small requests per collection (under 0.1 s).
- **Edits re-run more queries** because of the references: editing one post re-runs 1,257 queries
  (the post, the 6 posts that relate to it, and all 1,250 list, tag, category and author pages,
  which filter or sort all posts). Only the edited post's page-data changes, so one page's HTML is
  written. Editing one author re-runs 1,006 (its 100 posts, the posts that show it in their related
  posts, and the list and category pages with one of its posts).
- **Incremental queries** ran on the main thread at 130–150/s at first, against 1,400–1,900/s for the
  1,021 of the small profile. Changes this profile led to (median of 5 post-edit builds with delta
  sync, the query step: 8.0 s → about 1.1 s):
  - the query engine merges what the resolvers of a view set read once, instead of for every query
    that filters on a linked field (each author and category page merged the dependencies of all
    20,000 posts);
  - inline objects are only tracked when a resolver may look up root nodes (custom resolvers,
    `@fileByRelativePath`, `fromNode`), instead of walking every node read;
  - stale-node checks skip the nodes of stateful source plugins without reading them (the
    logfile store keeps each node's owner in its index);
  - one scan per node type: the first scan keeps slim copies of the nodes (without their
    top-level strings of 1 KB or more, within 128 MB per thread) and every filter/sort shape and
    value index of the type is built from them, instead of one scan of every whole node per shape
    (four per build here). Query workers keep their own;
  - connections return copies of the slim nodes when the query reads none of their left-out
    fields (every selected field read as is or by `@link`/`@dateformat` of its own field), instead
    of decoding whole posts: createPages' `id` and `slug` of every post, the 20 posts of each list
    page. This also halves the peak memory of warm builds (about 1.1 GB → 500–600 MB).

  What remains is the one scan per type (about 0.4 s) and the post pages, which read the body.

- Editing the template re-renders all 21,252 pages from their page-data: 1.5 GB read and written.
- Reproduce: `cd examples/benchmark-api && node bench.mjs --posts 20000 --profile large` (and
  `--profile small`). `--sections <n>` changes the size of the bodies, `--latency <ms>` delays every
  API response (a remote CMS instead of localhost), and `--sites markdown,api,api-delta` adds the
  Markdown site with the same bodies (the references, images and author/category pages are API-only,
  so that site has fewer pages and no author scenario). `bench.mjs` also reports the output sizes,
  sourcing time and the number of page queries per scenario.

### Page queries

The page queries alone, without bundling and rendering: every page of the API site's large profile
(posts by id with `@link`ed authors, categories and 6 related posts, `@dateformat`, list pages,
and tag, author and category pages that filter all posts), run the way a query worker runs them,
with the default logfile store. Median of the runs of the code before the compiled query execution
(cccf823) and of the current code, interleaved (5, 3 and 2 invocations of 3 runs each), on a 4-core /
15 GB Linux VM that ran this benchmark slower than the builds above (compare within each table):

| Pages   | Node 22.23 before |  after | speed-up | Bun 1.4.4 before |  after | speed-up |
| ------- | ----------------: | -----: | -------: | ---------------: | -----: | -------: |
| 10,001  |            3.89 s | 1.72 s |    2.27× |           3.40 s | 1.68 s |    2.02× |
| 50,001  |            23.1 s | 7.43 s |    3.10× |           17.7 s | 8.56 s |    2.07× |
| 200,000 |             114 s | 39.7 s |    2.86× |           86.6 s | 36.1 s |    2.40× |

| Memory (MB): retained heap / peak RSS | Node before |       after |  Bun before |     after |
| ------------------------------------- | ----------: | ----------: | ----------: | --------: |
| 10,001 pages                          |    69 / 235 |    47 / 229 |    55 / 217 |  55 / 213 |
| 50,001 pages                          |   136 / 650 |   156 / 424 |   118 / 417 | 116 / 362 |
| 200,000 pages                         | 472 / 1,974 | 310 / 1,567 | 372 / 1,065 | 375 / 973 |

The results and the recorded dependencies of all queries are the same (the benchmark compares a
digest of them). In a build, the query workers render the pages of each batch right after
querying it, so the "run page queries" step also contains rendering; its line shows the workers'
query time (`workers busy … in total`). Reproduce: `node examples/benchmark-api/query-bench.mjs
--pages 50000` (and `bun …`; `--dist <dir>` measures another build of little-gatsby).

### Why it is faster

- Rolldown builds the client and SSR bundles in under a second, **while** page queries run.
- **Parallel query running** in worker threads, which read nodes from the same datastore file. The same workers then render
  the HTML of their pages, so query results never have to be transferred back.
- An in-memory query engine with lazily built `eq` indexes, a result cache for list queries
  (pagination, tags) and materialization of resolver fields only when filters or sorts need them.
  `in` filters use a value index of the nodes' filter values. Id lists, indexes and results are
  invalidated per node type: the page node of a `createPage` between two queries of `createPages`
  keeps the caches of every other type.
- **Compiled query execution** instead of graphql-js' `execute`: a query document is compiled once
  into a plan. The fields of a selection set are collected once, not for every node of a list, the
  arguments of little-gatsby's own resolvers are computed once per query, fields without a resolver
  are read without a resolve info, and `@link` by id, `@dateformat` and `x(id: { eq })` answer
  without promises (the executor calls synchronous variants of them; the schema keeps Gatsby's
  async resolvers for plugins). Page query results are plain objects: graphql-js' prototype-less
  ones are dictionaries that Node's `JSON.stringify` writes about 1.7× slower. Results, resolver
  calls and recorded dependencies are graphql-js'. A query with an error runs again on graphql-js,
  which reports it, and so do documents the plan doesn't cover (introspection, `@skip`/`@include`
  with variables).
- **Page queries in WebAssembly**: the page queries of a build run in `lg-data.wasm` (Rust, in
  [`little-gatsby-wasm`](packages/little-gatsby-wasm)), in the query workers and in the main thread. The main
  thread builds a sealed store of the fields the queries read, from the logfile datastore's data
  file (its segment files in the `"partitioned"` cache layout), in one shared WebAssembly memory; each thread hands it a batch of 64 pages per call and gets
  back each page's result JSON and dependencies, byte for byte what the JS path writes. Queries it
  can't run (custom resolvers, `SitePage`, filters and sorts on nested fields, …) and other
  datastores run in JS. With 400k posts a cold build peaked at 1.81–1.83 GB instead of 2.7–3.1 GB
  and took 161–163 s instead of 184–189 s. `LITTLE_GATSBY_WASM_DATA=0` runs every page query in JS,
  `=verify` runs both and compares them (debugging aids, see
  [the architecture notes](docs/architecture-wasm-data.md)).
- `@dateformat` compiles English format strings once (dayjs' tokens, including its
  `localizedFormat` and `advancedFormat` ones) and formats the date's UTC fields without dayjs.
  Other locales, `fromNow`, `difference` and years outside 1000–9999 still use dayjs.
- Filters on the values of resolvers (e.g. `author: { id: { eq: $id } }` on a `@link` field, or
  `elemMatch` on linked nodes) use a value index of the materialized values, instead of testing
  every node for each page. Sorts compare precomputed keys.
- Plugin caches live in one SQLite database shared by the main process and all workers (like Gatsby's
  LMDB cache, but built into the runtime). Values of 1 KB or more are stored zstd-compressed (the
  runtime's own zstd, level 1) when that saves at least an eighth. With gatsby-transformer-remark
  and 100k posts the plugin cache takes half the space (1.2 GB → 0.6 GB; long posts: a third),
  and a cold build on Node about 7% longer (compressing every AST, 4 cores), within noise on Bun.
  Sites whose plugins cache little (most CMS source plugins) store and pay about nothing.
- **Incremental query running**, like Gatsby's page dependency tracking. Every page query records the nodes
  it read and the node types it queried as a whole. That covers links, `parent`/`children`, `nodeModel`
  calls and the values resolved for filters and sorts. The next build re-runs only queries whose
  dependencies, query text, page context or the schema changed. A node change is detected by its
  `contentDigest`, its `createNodeField` fields and its parent/children.
- Incremental HTML: a page is re-rendered only if its query result, template or the bundles changed.
  Pages with an unchanged query are rendered from their existing `page-data.json`, which the
  worker that renders the page reads. The build hash is derived from the client manifest, so
  bundles are deterministic. Like Gatsby, the build trusts its own record of the files it wrote
  and does not check `public/` page by page: files deleted from `public/` by hand are not restored
  until their page changes. Delete `public/` to rebuild everything.
- No work, no workers: when few queries are dirty they run in the main thread. Starting query workers
  costs time and memory, so they only start when that pays off.

## Setup

### Drop-in (recommended)

Install little-gatsby **as `gatsby`** so that `import { Link } from "gatsby"`, `gatsby/graphql`, types
and the `gatsby` CLI resolve to it:

```json
{
  "dependencies": {
    "gatsby": "npm:little-gatsby@^0.1.0",
    "react": "^19.0.0",
    "react-dom": "^19.0.0"
  },
  "overrides": {
    "gatsby": "$gatsby"
  }
}
```

React 18 works too (`"react": "^18.0.0"`, `"react-dom": "^18.0.0"`).

`overrides` is for npm. Official Gatsby plugins declare a peer dependency on `gatsby@^5`, which
little-gatsby's version (0.1.0) does not satisfy; `"$gatsby"` resolves those peer dependencies to
the `gatsby` of `dependencies`. Without it `npm install` stops with `ERESOLVE`, or, in a site that
has a `package-lock.json`, only warns and writes a lockfile that the next `npm install` and `npm ci`
reject. (`--legacy-peer-deps` works too, but it has to be given on every install or set in
`.npmrc`, and it turns off npm's peer dependency handling for the whole tree.)

pnpm 11 and later fail the install (`ERR_PNPM_IGNORED_BUILDS`) while dependencies with install
scripts are neither allowed nor denied: `msgpackr-extract` (msgpackr's optional native decoder) and
`lmdb` (a dependency of `gatsby-core-utils`, which Gatsby plugins use).
Both install prebuilt binaries as optional dependencies, so their scripts need not run. In
`pnpm-workspace.yaml`:

```yaml
allowBuilds:
  lmdb: false
  msgpackr-extract: false
peerDependencyRules:
  allowAny: [gatsby] # the Gatsby plugins' peer dependency (otherwise pnpm warns)
```

(pnpm 10 only warns; it reads `allowBuilds` from 10.26 on.) Yarn and Bun need neither: Yarn warns
about the peer dependency, Bun skips the install scripts (except sharp's, which it trusts by default).

Sites with gatsby-plugin-sharp or gatsby-plugin-manifest also need `sharp: true` in `allowBuilds`
(pnpm 10 before 10.26: `onlyBuiltDependencies: [sharp]`): the sharp 0.32 they pin downloads its
libvips in its install script. When the script doesn't run, the build fails with `Something went
wrong installing the "sharp" module`. Yarn 4 needs the version in the alias:
`yarn add gatsby@npm:little-gatsby@^0.1.0`.

(pnpm workspaces: `"gatsby": "workspace:little-gatsby@*"`, see [`examples/blog`](examples/blog).)

Without the alias it also works: install `little-gatsby` and run the `little-gatsby` CLI. Inside the
bundles `gatsby`, `gatsby-link`, `gatsby-script`, `@reach/router` and `@gatsbyjs/reach-router` are
aliased automatically. For Node plugins, `require("gatsby/…")` is redirected by a module resolution hook
(`module.registerHooks` on Node, `Module._resolveFilename` on Bun).

### Requirements

- Node.js 22 (≥ 22.22.3), 24 (≥ 24.11.1) or newer, or Bun (tested with 1.4)
- React 18 or 19 (`react`, `react-dom`)

### CLI

```
gatsby develop  [-H host] [-p port]     # dev server with SSR + HMR, GraphiQL at /___graphql
gatsby build    [--prefix-paths] [--docker]  # static build into public/
gatsby serve    [-p port]               # serve public/ (client-only routes + 404 pages)
gatsby clean                            # delete .cache and public
gatsby info     [--json]                # environment report for bug reports
gatsby --version
```

`gatsby info` prints the little-gatsby, runtime and OS versions, memory and the heap limit (and where
it comes from), the site's gatsby-* files, the size of `.cache` and `public`,
the installed versions of React, Vite, TypeScript and the site's gatsby plugins next to the ranges in
`package.json`, and the `LITTLE_GATSBY_*`, `NODE_OPTIONS`, `BUN_OPTIONS` and `BUN_JSC_*` settings. It doesn't load gatsby-config, prints the home
directory as `~` and leaves out `GATSBY_*` variables (they often hold API keys), so the report can be
pasted into an issue. Unknown commands get a "did you mean" hint and unknown options a warning.

`gatsby build --docker` builds with [`cacheLayout: "partitioned"`](#cachelayout-partitioned), the
`.cache` layout for caches that travel between Docker builds, like `LITTLE_GATSBY_CACHE_LAYOUT=partitioned`
(it takes precedence over both). Use it on every build of the site: a build without it uses the
configured layout, and switching layouts starts with an empty cache.

With Bun: `bun --bun gatsby build` (gatsby-config/gatsby-node are then loaded by Bun itself).

## API compatibility

**Node APIs** (`gatsby-node`): `onPluginInit`, `onPreInit`, `onPreBootstrap`, `sourceNodes`,
`onCreateNode` (+ `shouldOnCreateNode`), `createSchemaCustomization`, `setFieldsOnGraphQLNodeType`,
`createResolvers`, `createPages`, `createPagesStatefully`, `onCreatePage`, `onPreExtractQueries`,
`onPostBootstrap`, `onPreBuild`, `onPostBuild`, `onCreateDevServer` (Express compatible `app`),
`resolvableExtensions`, `preprocessSource`, `pluginOptionsSchema` (Joi, incl. `subPlugins()`),
`onCreateWebpackConfig`, `onCreateBabelConfig` (compatibility shims, see below), plus the new
`onCreateViteConfig`. Callback-style APIs (three parameters) are supported.

**API helpers** (first argument): `actions`, `store`, `emitter`, `reporter`, `cache`, `getCache`,
`getNode`, `getNodes`, `getNodesByType`, `getNodeAndSavePathDependency`, `loadNodeContent`,
`createNodeId` (same UUIDs as Gatsby), `createContentDigest` (same digests), `pathPrefix`, `basePath`,
`schema.build*Type`, `tracing`, `parentSpan`, `traceId`, `graphql` (where Gatsby provides it).
Plugin cache keys are strings or numbers (`1` and `"1"` are the same key); other keys make
`cache.get`/`set`/`del` reject with a `TypeError`. Plugin cache values are stored like node values
("Every store gives a node the same values" under [Node datastore](#node-datastore)): `cache.set`
encodes the value right away, so changing the object afterwards changes nothing, and a value that
can't be encoded makes `cache.set` reject. Don't change an object that `cache.get` returns either:
the reads of a thread share it, like nodes from `getNode()`. (Gatsby's cache stores JSON, so a
`Date` comes back as a string there and a `Map` as `{}`.) What a run writes with
`cache.set`/`del`/`reset` becomes permanent together with its nodes: the next start reverts what a
run wrote after it last persisted its nodes (files in `cache.directory` are not reverted; see
[Node datastore](#node-datastore)).

**Actions**: `createNode`, `deleteNode`, `touchNode`, `createNodeField`, `createParentChildLink`,
`createPage`, `deletePage`, `createRedirect`, `createTypes`, `createFieldExtension`,
`addThirdPartySchema`, `printTypeDefinitions`, `createResolverContext`, `createJobV2` (runs
`gatsby-worker` jobs), `setPluginStatus`, `setRequestHeaders`, `enableStatefulSourceNodes`,
`setWebpackConfig`/`replaceWebpackConfig`, `setBabel*`. These follow Gatsby's semantics and
restrictions: owner checks, type ownership, `TOUCH_NODE` for unchanged digests, cascading
`onCreateNode`/`onCreatePage`, stale-node deletion by root ancestor, and restricted actions per API.
The deprecated Jobs API v1 (`createJob`/`setJob`/`endJob`), `unstable_createNodeManifest` (Gatsby
Cloud previews) and `addRemoteFileAllowedUrl` (Image CDN) can be called and do nothing.
Completed `createJobV2` jobs are kept between builds, like Gatsby's: a job with the same name, args,
output directory and input file contents resolves with its earlier result without running again
(e.g. gatsby-plugin-sharp's images when only a template's query changed), as long as its output
directory still exists. Inputs are compared by content, so a file that was only touched is not
processed again (a job with an input that is not a readable file, e.g. a directory, is not kept).
The records live in the plugin cache, in both cache layouts: they are deleted with it (changed
plugins, config or gatsby-node, `gatsby clean`), and at the next start, those whose inputs or output
directory are gone are dropped, as are those superseded by the same job with other args (e.g.
another image size) in a later build.

**GraphQL**: Gatsby 5 schema. That covers inference (dates, `___NODE` links, unions, File links by relative path,
`mapping`, conflict detection, `childX`/`childrenX`), `@dontInfer`/`@infer`/`@childOf`/`@mimeTypes`/
`@nodeInterface`, `@link`/`@dateformat`/`@fileByRelativePath`/`@proxy` and custom field extensions,
`x(...)` / `allX(filter, sort, skip, limit)` with all operators (`eq ne in nin regex glob gt gte lt lte
elemMatch`), Gatsby 5 nested `sort`, `distinct`/`group`/`min`/`max`/`sum`, `pageInfo`, Node interfaces,
third-party schemas, `context.nodeModel` (`findAll`, `findOne`, `getNodeById`, `getNodesByIds`, …),
`info.originalResolver` and fragments.

**SitePage nodes** (`allSitePage`, `sitePage`) are created once something reads them: a page or static
query that selects them, a query or `nodeModel` read of them in a plugin (e.g. gatsby-plugin-sitemap in
`onPostBuild`), `getNode("SitePage …")`, `getNodesByType("SitePage")`, `getNodes()` or a node action on
one of them. Until then `createPage` creates none: sites that never read them save a content digest and
a datastore write per page (a touch on warm builds). The first read creates the nodes of all pages
created so far, in page order, before it is answered, and a build after one that read them creates them
from the start. Query workers can't create them: pages whose queries read them there (e.g. through a
resolver calling `nodeModel.findAll({ type: "SitePage" })`) are built again once the main thread created
them, in query workers when there are many. As before, `onCreateNode` is not called for SitePage nodes.
For a plugin that reads them in a way little-gatsby doesn't notice (e.g. `emitter` events of SitePage
nodes), `LITTLE_GATSBY_LAZY_SITE_PAGE_NODES=false` creates them with every page, as before.

**SSR APIs** (`gatsby-ssr`): `onRenderBody`, `onPreRenderHTML`, `replaceRenderer`, `wrapRootElement`,
`wrapPageElement`, and custom `src/html.js`.

**Browser APIs** (`gatsby-browser`): `onClientEntry`, `onInitialClientRender`, `onPreRouteUpdate`,
`onRouteUpdate`, `onRouteUpdateDelayed`, `shouldUpdateScroll`, `wrapRootElement`, `wrapPageElement`,
`replaceHydrateFunction`, `onPrefetchPathname`, `onPostPrefetchPathname`, `disableCorePrefetching`,
`registerServiceWorker` + `onServiceWorker*`, `onCaughtError` + `onUncaughtError` (Gatsby 5.16, React 19).

**`gatsby` exports**: `Link`, `navigate`, `withPrefix`, `withAssetPrefix`, `parsePath`, `graphql`,
`useStaticQuery`, `StaticQuery`, `StaticQueryContext`, `Script` (`post-hydrate`, `idle`),
`PageRenderer`, `prefetchPathname`, `useScrollRestoration`, and little-gatsby's `useLink`,
`LinkProvider` and `useLinkConfig` (see [Customizing `Link`](#customizing-link)). Types: `GatsbyConfig`, `GatsbyNode`,
`GatsbySSR`, `GatsbyBrowser`, `PageProps`, `HeadFC`, `HeadProps`, `ResultOf`, `VariablesOf`, … (`gatsby/graphql`,
`gatsby/reporter` and `@reach/router` are available too.)

**Pages**: `src/pages`, `[param]`/`[...]` client-only routes, `{Type.field}` collection
routes with `gatsbyPath`, `/404.html` and 404 pages of site sections (`notFoundPages`), `trailingSlash`,
`pathPrefix`/`assetPrefix` with `--prefix-paths`, `matchPath`, browser redirects, and themes: a theme's
gatsby-config adds its `plugins` (resolved from the theme) and `siteMetadata` (the site's values win,
other options log a warning), and its `src/pages` are built.

**gatsby-config**: `siteMetadata`, `plugins`, `pathPrefix`, `assetPrefix`, `trailingSlash`, `mapping`,
`jsxRuntime`/`jsxImportSource`, and in develop `proxy` (through Vite's `server.proxy`) and
`developMiddleware`. `flags` and `polyfill` have no effect. `headers`, `adapter` and `graphqlTypegen`
are ignored with a warning.

### Compatibility shims

- **`onCreateWebpackConfig`** runs with webpack-like helpers. `resolve.alias` and `DefinePlugin`
  definitions are translated to Vite; loaders and rules are ignored (Vite handles CSS, assets, Sass and PostCSS
  natively). Use `onCreateViteConfig` or `vite` in gatsby-config for anything else.
- **Babel APIs** are accepted and have no effect, except for two plugins that Oxc has a port of:
  - `babel-plugin-styled-components` (e.g. from `gatsby-plugin-styled-components`): its options drive
    Oxc's styled-components transform, with stable component ids always on so dev SSR and the browser
    generate the same class names.
  - `babel-plugin-react-compiler`, in the site's `.babelrc`/`babel.config.*` or from `setBabelPlugin`:
    turns on React Compiler with its options (see [React Compiler](#react-compiler)).
  - `babel-plugin-parse-static-images` (from `gatsby-plugin-image`): a Vite transform gives each
    `<StaticImage>` the image data that the plugin's `preprocessSource` generated (with the plugin's
    own parser and hashing), or the error the component shows. It works in `.js`, `.jsx` and `.tsx`
    files, also outside `src/` (gatsby-browser/gatsby-ssr files of plugins, themes). In develop a
    changed `StaticImage` or a changed source image gets its new images on the next hot update.
- **CommonJS `gatsby-browser`/`gatsby-ssr` files** and CJS npm plugins are converted for Vite's dev
  server. `require("./global.css")` works.
- **JSX in `.js` files** works as in Gatsby, in the site and in the packages of its plugins (which get the
  site's transforms, like Gatsby compiles the packages that use gatsby).
- **Hydration mismatches** in develop are printed in the terminal (page path, message, component stack),
  not only in the browser console – including React 18's attribute warnings (e.g. `className did not
  match`), which React does not repair: the DOM keeps the server value.
- **`onCaughtError`/`onUncaughtError`** become React 19's root options of the same name only when a plugin
  or the site implements them, and then behave as in Gatsby: an uncaught error is logged with
  `console.error` before the API runs, a caught one only goes to the API. Gatsby always sets both, so on
  Gatsby with React 19, errors an error boundary caught are never logged and uncaught ones never reach
  `window.onerror`, on every site. Here, sites that don't use the APIs keep React's own error reporting.
  React 18 has no such options and never calls them.
- **`<html>`/`<body>` inside `Head`** compile to `HtmlAttributes`/`BodyAttributes`, because React 19 treats them
  as document singletons (and React 18 can't render them inside a `Head` either).
- **`Head` on React 18** works like Gatsby 5: on the server the `Head` export is rendered on its own
  (with the same wrappers and contexts as the page) into `<head>`, with `data-gatsby-head` markers; in
  the browser it renders into a detached element and is synced into `<head>` in the same commit as the
  page. Unlike React 19, scripts and styles of a `Head` export end up in `<head>` too.
- **`GatsbyImageData`** is a built-in scalar (JSON values), as in Gatsby 5: plugins declare
  `gatsbyImageData: GatsbyImageData!` (gatsby-plugin-image, gatsby-transformer-sharp, CMS source
  plugins).
- **`/static/` URLs in develop** (files plugins write to `public/static`, e.g. processed images) are
  served before Vite, without its warning about its `publicDir` (the site's `static/`).
- **CommonJS dependencies of plugin packages** in develop: Vite doesn't pre-bundle plugin packages (so
  the site and their gatsby-browser files share one copy) and doesn't discover what files in
  node_modules import. So the CommonJS packages that a plugin's browser entry imports (its
  `browser` field, `exports` browser condition or `module` field, following relative imports; not
  `main`, which is Node code in source and transformer plugins) are pre-bundled as nested `optimizeDeps.include` entries (`"gatsby-plugin-image > prop-types"`), with
  Vite's interop. The plugins' own CommonJS files are converted to ESM by little-gatsby, and the ES
  modules that import them get what webpack gives: `module.exports`' properties for `import * as ns`
  and for named imports the converter can't see, and `exports.default` for the default import of a
  module compiled from ESM (`__esModule`, e.g. gatsby-plugin-manifest's gatsby-browser importing its
  Babel-compiled helpers).
- **The cache key** includes the plugin options as gatsby-config sets them, before `onPreInit`: what a
  plugin adds there (gatsby-plugin-manifest's digest of its icon file) doesn't delete the cache.
- **Jobs** (`createJobV2`, e.g. gatsby-plugin-sharp's image processing) that page queries create are
  finished before `onPostBuild`, like Gatsby. Query workers send theirs to the main thread, like
  Gatsby's worker messaging: it runs them, deduplicated across workers and with one concurrency limit,
  and replies with the result. Like in Gatsby's main process, a `gatsby-worker` function shares the
  main thread's event loop: one that computes synchronously (rather than in native code, like sharp)
  runs one at a time. `process.env.gatsby_executing_command` is set as gatsby-cli sets it, so
  gatsby-plugin-sharp processes images on their first request in develop. Completed jobs are kept
  between builds (see API compatibility).
- **Resolvers** get the query's variables in their context, like Gatsby: for page queries the page
  (`componentPath`, `path`) and its context.
- **`gatsby-core-utils` md5File** is replaced by a native implementation (see Performance).
- **`gatsby-core-utils`' remote file database** (`fetchRemoteFile`, used by `createRemoteFileNode`,
  and its mutexes) is kept in the built-in SQLite (`.cache/data/gatsby-core-utils.sqlite`) instead
  of the `lmdb` 2.5.3 it pins, which doesn't load on Bun.

### Not supported (yet)

- Rendering modes other than SSG. A page that exports `getServerData` (SSR) fails the build, with steps to
  move its data into the page query or the browser. Deferred pages (`defer: true`, DSG) are built statically.
- Gatsby Functions, adapters (`adapter` and `headers` in gatsby-config are ignored with a warning), Image CDN.
- Component shadowing of themes: files in `src/<theme name>/` of the site or of another theme stop the build.
  The error lists the steps to make the theme a local plugin: copy it to `plugins/<name>/`, move its `plugins`
  and `siteMetadata` into your gatsby-config, add `gatsby-plugin-page-creator` for its `src/pages`, point
  imports of the theme package to the copy (e.g. with `vite.resolve.alias`), and apply the shadowed files to
  the copy.
- `gatsby-plugin-offline`: it needs webpack's `webpack.stats.json`, so the build stops and explains how to
  remove its service worker (`gatsby-plugin-remove-serviceworker`) or keep offline support with your own
  `sw.js` and `registerServiceWorker`.
- Partytown: `<Script strategy="off-main-thread">` runs the script on the main thread when the
  browser is idle (like `idle`), `forward` and `partytownProxiedURLs` are ignored.
- Slices: `createSlice` logs a warning and is ignored, a page rendering `<Slice>` fails to build, and
  `<Slice allowEmpty>` renders nothing. Render the slice component directly: pass its `sliceContext`
  as props, and turn its `export const query` into `useStaticQuery` or part of the page query.
  `page-data.json` keeps an empty `slicesMap` (Gatsby's format).
- A render error inside a `<Suspense>` boundary fails the page, as in Gatsby (React would ship the
  fallback instead).
- Plugins that depend on webpack/Babel internals other than the ones under
  [Compatibility shims](#compatibility-shims).
- `graphqlTypegen`: Gatsby's `Queries.*` types are not generated (a warning points to typed `graphql()`
  queries, see [Typed GraphQL](#typed-graphql-gqltada), and to GraphQL Code Generator). GraphiQL loads its
  UI from a CDN.

## little-gatsby specific configuration

```ts
// gatsby-config.ts
import type { GatsbyConfig } from "gatsby"

const config: GatsbyConfig = {
  // ... all Gatsby options ...
  datastore: sqliteDataStore(), // node storage (see "Node datastore"), default: logFileDataStore()
  reporter: loggerTransport(logger), // where log output goes (see "Logging")
  vite: { css: { preprocessorOptions: { scss: {} } } }, // merged into the Vite config
  renderWorkers: 3, // worker threads for queries + HTML (default: cores - 1)
  parallelQueryRunning: true, // default: on when 500+ queries (2,000+ on large sites) have to run
  inlineCss: false, // Gatsby inlines CSS; little-gatsby links it by default
  inlinePageData: false, // inline page-data into the HTML
  devSSR: true, // server-render in develop
  renderer: undefined, // react-dom 18/19 (default); e.g. redact() from little-gatsby-redact (experimental)
  gqlTada: undefined, // types for graphql() and QueryResult<"Name">: by default for TypeScript sites using them (see below)
  notFoundPages: ["/de", "/fr"], // 404 pages of site sections (see "Multiple 404 pages")
  prefetch: "viewport", // when <Link> prefetches pages: "viewport" (default, like Gatsby), "intent" or false
  cacheLayout: "single", // "partitioned": for caches in Docker image layers (see "Incremental builds in Docker")
  reactCompiler: true, // React Compiler without Babel (Oxc's port, experimental; see "React Compiler")
}
export default config
```

Plugins can extend the Vite config with the `onCreateViteConfig({ stage, getConfig })` Node API. It
returns a partial config that gets merged.

`renderer` names what turns the React elements into HTML and DOM, instead of react-dom: the value a
renderer package's function returns, such as `redact()` from
[`little-gatsby-redact`](packages/little-gatsby-redact). The renderer interface (`Renderer`, `RendererServer`,
`RendererClient`, … in `little-gatsby/node`) is experimental and may change between versions.

### Link prefetching

Like Gatsby, `<Link>` prefetches the pages it links to once the link is visible: their page-data and
the JS/CSS of their component (`<link rel=prefetch>`, nothing runs), four pages at a time every 3 s
when the browser is idle. A page is no longer prefetched when its last visible link scrolls out of
view, also while its page-data is downloading. On intent the whole page is loaded, ready to render:
when the pointer stays on a link for 50 ms (Gatsby: right away, on every link the mouse passes over),
when the link gets focus (keyboard) and when it is pressed (touch screens have no hover). Nothing is
prefetched for visitors with Save-Data or a 2G connection.

Sites whose page-data is large (e.g. list pages linking to many Markdown posts) can prefetch on
intent only, for the whole site or for single links:

```ts
// gatsby-config.ts
prefetch: "intent", // "viewport" (default), "intent" or false
```

```tsx
<Link to="/archive/" prefetch={false}>Archive</Link>  {/* never prefetched */}
<Link to="/blog/" prefetch="viewport">Blog</Link>     {/* overrides the site's option */}
```

`prefetchPathname()` and the `onPrefetchPathname`, `onPostPrefetchPathname` and
`disableCorePrefetching` Browser APIs work as in Gatsby with every option.

### Customizing `Link`

`<Link>` works like Gatsby's. On top of that it can be adjusted at three levels, from a single link
to every link of the site (also the links of plugins and themes, which a wrapper component can't
reach):

**A single link: `as` and `prefetch`.** `as` renders another element or component than `<a>`. It
gets `href`, `onClick`, `onMouseEnter`, `onMouseLeave`, `onFocus`, `onPointerDown`, `aria-current` and `className`/`style` with the
active ones, and the other props of the `<Link>` (typed by the component's props):

```tsx
import { Link } from "gatsby"
import { Button } from "@mui/material"

;<Link to="/pricing/" as={Button} variant="contained" prefetch="intent">
  Pricing
</Link>
```

`prefetch` overrides the site's option for this link (see [Link prefetching](#link-prefetching)).
For `"viewport"` the component has to forward its `ref` to the DOM element.

**Your own link component: `useLink()`.** The hook has all of `<Link>`'s behavior without its
markup: path prefix, `trailingSlash`, relative paths, active state, prefetching and client-side
navigation (plain left clicks without a `target`). Spread `linkProps` on anything that renders an
`<a>`, and use the state for whatever the design needs (no `getProps` that overrides
`activeClassName`):

```tsx
import { useLink } from "gatsby"

function NavItem({ to, children }: { to: string; children: React.ReactNode }) {
  const { linkProps, isActive } = useLink({ to, partiallyActive: true })
  return (
    <a {...linkProps} className={isActive ? "nav-item nav-item--active" : "nav-item"}>
      {isActive && <Indicator />}
      {children}
    </a>
  )
}
```

It takes `to`, `state`, `replace`, `partiallyActive`, `prefetch`, `target` and the handlers to chain
(`onClick`, `onMouseEnter`, `onMouseLeave`, `onFocus`, `onPointerDown`), and a `ref` to merge as the second argument. It returns
`href`, `isCurrent`, `isPartiallyCurrent`, `isActive`, `isExternal`, `location` and `linkProps`.

**Every link: `<LinkProvider>`.** Defaults for `prefetch`, `activeClassName`, `activeStyle` and
`partiallyActive`, or a `component` that renders every `<Link>` below it. A `<Link>` that this
component renders is the built-in one, so it can wrap it, e.g. to add a locale prefix:

```tsx
// gatsby-browser.tsx and gatsby-ssr.tsx
import { forwardRef } from "react"
import { Link, LinkProvider, type GatsbyLinkProps, type GatsbyBrowser } from "gatsby"

const LocalizedLink = forwardRef<HTMLAnchorElement, GatsbyLinkProps>((props, ref) => {
  const locale = useLocale()
  const to = props.to.startsWith("/") ? `/${locale}${props.to}` : props.to
  return <Link {...props} to={to} ref={ref} />
})

export const wrapRootElement: GatsbyBrowser["wrapRootElement"] = ({ element }) => (
  <LinkProvider component={LocalizedLink} activeClassName="active" prefetch="intent">
    {element}
  </LinkProvider>
)
```

A provider's `prefetch` overrides gatsby-config's `prefetch` for the links below it. Providers can be nested (the inner one overrides the values it sets), e.g. `prefetch={false}` for a
long list of links. A link's own props win over the provider's defaults. `useLinkConfig()` returns
the merged configuration. `navigate()` is not affected by `LinkProvider`.

### React Compiler

[React Compiler](https://react.dev/learn/react-compiler) runs without Babel, with Oxc's Rust port of it
(experimental). Install [`oxc-transform-react`](https://www.npmjs.com/package/oxc-transform-react), and
on React 18 also `react-compiler-runtime`, then turn it on in gatsby-config:

```bash
npm install -D oxc-transform-react
```

```ts
// gatsby-config.ts
const config: GatsbyConfig = {
  reactCompiler: true, // or an object with React Compiler's options:
  // reactCompiler: { compilationMode: "annotation", panicThreshold: "critical_errors" },
}
```

A site that already uses `babel-plugin-react-compiler` in its `.babelrc` or `babel.config.*` (or a
plugin that registers it with `setBabelPlugin`) needs no option: its options are used, and options
the port has no equivalent for (`logger`, function-valued `environment` settings) are ignored with a
warning. `reactCompiler: false` turns it off in any case.

- **What is compiled**: the site's sources (also JSX in `.js` files) and linked workspace packages,
  but nothing in `node_modules` (React Compiler's default, as with the Babel plugin), so gatsby
  themes and npm plugins only with `sources`: substrings of the path (replacing the default), or a
  function, e.g. `sources: (file) => !file.includes("/node_modules/") || file.includes("/gatsby-theme-")`.
- **Target**: the installed React (`target: "18"` imports `react-compiler-runtime`); 19 with another
  `renderer` such as Redact, which provides `react/compiler-runtime`.
- **`outputMode`**: `"client"` (default) uses the compiled output in the browser and the SSR bundle.
  `"ssr"` gives the SSR bundle React Compiler's server output (no memoization, no event handlers or
  effects) and the browser the compiled one. `"lint"` leaves the code unchanged and only prints React
  Compiler's diagnostics: a way to find the components it would skip before turning it on.
- **Diagnostics** (rule violations, components React Compiler skipped) are printed with
  `reportDiagnostics: true` (on by default in lint mode), once per file and change, with a code
  frame. With `panicThreshold: "critical_errors"` or `"all_errors"`, they fail the build.
- **Fast Refresh** works with compiled components in `develop`: edits show and state is kept.
- Compiled files get their TypeScript removed by Oxc's port, not by Vite with the tsconfig's
  settings. Files React Compiler does not change are left to Vite.

### Typed GraphQL (gql.tada)

TypeScript can't type Gatsby's `graphql` tagged templates. In little-gatsby, `graphql` is also a
function, in [gql.tada](https://gql-tada.0no.co)'s form, and TypeScript infers the result of a
query from the query and the site's schema:

```tsx
import { graphql, useStaticQuery, type PageProps, type ResultOf } from "gatsby"

export default function BlogPost({ data }: PageProps<ResultOf<typeof query>>) {
  return <h1>{data.markdownRemark?.frontmatter?.title}</h1> // string (`title: String!`)
}

export const query = graphql(`
  query BlogPost($id: String!) {
    markdownRemark(id: { eq: $id }) {
      frontmatter {
        title
      }
      ...PostLink
    }
  }
`)

function Seo() {
  const { site } = useStaticQuery(
    graphql(`
      {
        site {
          siteMetadata {
            title
          }
        }
      }
    `),
  )
  // site: { siteMetadata: { title: string | null } | null } | null
}
```

- `graphql()` calls are extracted and compiled away like the tags: page queries, static queries
  (`useStaticQuery`, `<StaticQuery>`) and fragments, with the same hashes. Only `graphql` imported
  from `"gatsby"` is compiled – not gql.tada's own `graphql`, e.g. for a client of another API. The
  query must be a string literal (no `${...}`); anything else is a build error.
- Fragments are global, as in Gatsby: every fragment of the site, its plugins and `.cache/fragments`
  can be spread by name. Fragment documents can also be passed as the second argument, as in gql.tada
  (`graphql(query, [PostLink])`), for the types: the build finds fragments by their names, which are
  global and unique, in the files it scans (`src/` of the site and its plugins). Fragments are not
  masked: results contain their fields, like the data.
- `ResultOf<typeof query>` and `VariablesOf<typeof query>` (exported by `"gatsby"`) give the types of
  a query's data and variables: `PageProps<ResultOf<typeof query>>`,
  `HeadProps<ResultOf<typeof query>>`. `useStaticQuery` and `<StaticQuery>` infer their data, and
  documents are `StaticQueryDocument`s. Explicit types (`useStaticQuery<Data>(…)`, `PageProps<Data>`)
  still win, and tagged templates keep their untyped results.
- Gatsby's tags get types by the names of their queries and fragments: `QueryResult<"Name">`,
  `QueryVariables<"Name">` and `FragmentResult<"Name">` (exported by `"gatsby"`), e.g.
  `PageProps<QueryResult<"BlogPostBySlug">>` for `graphql\`query BlogPostBySlug { ... }\``. The tags stay
  as they are, so the code still runs with Gatsby (whose types don't have these names). A name used by
  different queries is left out, with a warning.
- In Node APIs, the `graphql` helper (`createPages`, …) infers `data` from a query string literal once
  the types exist (without the site's fragments, which aren't available there). As in Gatsby,
  `graphql<Data>(…)` or the type the result is assigned to set the type instead, and strings that aren't
  literals give `data: unknown`. Since the helper has two signatures, a typed stand-in for it
  (`const fake: CreatePagesArgs["graphql"] = async (query: string, variables?: object) => …`) needs
  types for its parameters.
- The types come from `src/gatsby-graphql-env.d.ts`, which little-gatsby writes after extracting the
  queries in `build` and `develop` (and again in develop when the schema, the fragments or the queries
  change). It is generated for sites with a `tsconfig.json` once they use `graphql()` calls or the types
  above (sites with only tags get no new file), and never over a file little-gatsby did not write.
  Commit it, so that type checks work before the first build: until it exists, documents are typed
  `any` (and the Node API helper's `data` is `unknown`). `gqlTada: false` in gatsby-config turns it
  off, `gqlTada: { typesOutputPath: "types/gatsby-graphql-env.d.ts" }` moves it (your tsconfig must
  include it), and `gqlTada: true` generates it in any case. Its header turns off ESLint, oxlint,
  Biome, Prettier and oxfmt for it. A TypeScript program can only include the file of one site.
- Custom scalars: `Date` is a `string`, `JSON` is `any`, `GatsbyImageData` is gatsby-plugin-image's
  `IGatsbyImageData` when the plugin is installed, and others are `any` (as in Gatsby's typegen). Declare or override types
  in the global `GatsbyGraphQLScalars` interface:

  ```ts
  // src/graphql-scalars.d.ts
  declare global {
    interface GatsbyGraphQLScalars {
      JSON: Record<string, unknown>
    }
  }
  export {}
  ```

- gql.tada types fields that don't exist as `unknown` (the build reports the invalid query); a
  document it can't parse is a type error at the `graphql()` call.
- The types need TypeScript ≥ 5.0. gql.tada is not a dependency: its type definitions are included
  (MIT, `types/vendor/`).
- Gatsby's `graphqlTypegen` (`Queries.*` types) is not generated.

### Multiple 404 pages

Gatsby shows every unknown URL the same 404 page, `src/pages/404` (built as `/404.html`). With
`notFoundPages`, sections of the site get their own, e.g. one per language:

```ts
// gatsby-config.ts – src/pages/404.tsx (English), src/pages/de/404.tsx, src/pages/fr/404.tsx
const config: GatsbyConfig = {
  notFoundPages: ["/de", "/fr"], // the 404 page of a section is <section>/404/
  // or: section → its 404 page (any page, also one made with createPage)
  // notFoundPages: { "/de": "/de/404/", "/de-at": "/de/404/", "/fr": "/fr/introuvable/" },
}
```

- **Which page.** An unknown URL gets the 404 page of the longest section containing it, by whole
  path segments: `/de/a/b` is in `/de`, `/deutsch/x` and `/de-at/x` are not. All other unknown URLs
  get `/404.html`. Pages and client-only routes (`matchPath`) win. Sections are paths without
  `pathPrefix`.
- **Everywhere.** `develop` and `serve` answer with status 404 and the section's 404 page. In the
  browser, navigating to a missing page renders the section's 404 page; `location` and the `path`
  prop are the requested URL.
- **Build output.** The 404 page of a section is also built as `<section>/404.html` (next to
  `public/de/404/index.html`), the file static hosts look for. `.cache/not-found-pages.json` lists
  them (`{ "version": 1, "pages": [{ "prefix", "path", "source", "file" }] }`, longest prefix
  first), for `serve` and hosting plugins.
- **i18n plugins.** gatsby-plugin-react-i18next, gatsby-plugin-intl and gatsby-theme-i18n create
  `/de/404/` (with a catch-all `matchPath` such as `/de/*`) and `/de/404.html`: with them,
  `notFoundPages: ["/de", "/fr"]` is all it takes. The catch-all `matchPath` of a section's 404 page
  (also of `/de/404/` when the section is set to `/de/404.html`) is no client-only route then, so
  unknown URLs get status 404 instead of 200; the build warns about a `matchPath` that also matches
  URLs outside the page's sections. (Without the option, the build lists the sections that have a
  404 page; `notFoundPages: []` turns that off.)
- **Static hosts** serve `/404.html` for unknown URLs. For the sections' pages:
  - Cloudflare Pages and Workers static assets (`not_found_handling: "404-page"`) serve the nearest
    `404.html` up the path: nothing to do.
  - Netlify: `_redirects` rules such as `/de/*  /de/404.html  404`, the most specific section first
    (or `createRedirect({ fromPath: "/de/*", toPath: "/de/404.html", statusCode: 404 })` with
    gatsby-plugin-netlify). A client-only route inside a section needs a rule before it
    (`/de/app/*  /de/app/  200`).
  - nginx: `location /de/ { error_page 404 /de/404.html; }`; Apache: `ErrorDocument 404
    /de/404.html` in `static/de/.htaccess`; Vercel: `{ "handle": "filesystem" }, { "src":
    "/de/(.*)", "status": 404, "dest": "/de/404.html" }` in `routes`.
  - Hosts that only serve `/404.html` (GitHub Pages, S3, Firebase): the browser switches to the
    section's 404 page after loading.

  With `pathPrefix`, the rules include it (`/prefix/de/*`). gatsby-plugin-sitemap excludes only
  `/404` and `/404.html`: add `excludes: ["/**/404", "/**/404.html"]`.

### Node datastore

Nodes live in a pluggable datastore. The default, the **logfile store**, appends them to a file in
`.cache/data/logfile` and reads them back on demand, so they sit in the operating system's page
cache instead of the build's memory. No required native dependency (msgpackr uses its optional
prebuilt decoder when it is installed), Node.js and Bun.

```ts
// gatsby-config.ts
import { logFileDataStore } from "gatsby/node"
import { sqliteDataStore } from "little-gatsby-datastore-sqlite"

export default {
  datastore: logFileDataStore({ cacheSize: 20_000 }), // the default, with options
  // datastore: sqliteDataStore(), // the runtime's built-in SQLite
}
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
- `persist()` (before query workers start, at the end of a build, and when develop stops) writes
  little node data unless it compacts the file (below): the last buffered batch (fewer than 1,000
  nodes), the other records are on disk already. It appends the index entries that changed to an
  index log (under 0.5 MB with one node changed out of 300k) and rewrites the index snapshot only
  when the log gets long or after a compaction. Query workers load the index and read the same file,
  so they start in a fraction of a second.
- An updated node gets a new record. When superseded records take more than 64 MB and a quarter of
  the file, `persist()` copies the live records into a new file.
- The format does not depend on the runtime. (little-gatsby's cache key does: a build on Bun after
  Node.js, or on another Node.js major version, deletes the node store and starts over.)

Options: `dir` (directory of the data and index files, default `<cacheDir>/data/logfile`),
`cacheSize` (decoded nodes per thread), `segmented` (immutable segment files instead of one data
file, default: on with [`cacheLayout: "partitioned"`](#cachelayout-partitioned)).

`new LogFileDataStore({ dir, readonly: true })` opens a store without changing its files, and writes
throw (experimental); [`little-gatsby-devtools`](packages/little-gatsby-devtools) uses it.

**Every store gives a node the same values.** The logfile and SQLite stores take a
node's values when it is set (`createNode`, `createNodeField`, …), with the same msgpackr codec
(structured clone), whether the node is read in the main thread or a query worker, before or after
it was written:

- **Nodes are immutable.** Changing a node object after it was set is not kept, in any store. Don't
  change an object that `getNode()` returns either: depending on the store and its cache, the change
  is kept, kept for a while or lost. Gatsby documents nodes as immutable too.
- **Values**: plain data, `Date`, `Map`, `Set`, `RegExp`, `Error`, `BigInt`, typed arrays and
  `Buffer`s (decoded as copies) are kept. Class instances lose their prototype, and `-0` and holes
  in sparse arrays come back as `0` and `undefined`. A class instance with a `toJSON()` method is
  stored as what that method returns, e.g. a `URL` as its `href` (a plain object keeps its fields);
  Gatsby's LMDB store encodes nodes with msgpackr too. Functions, symbols and cyclic references
  don't reach the store: `createNode` and `createNodeField` drop them, like Gatsby. A value that
  contains one is rebuilt as plain data first: objects other than arrays, `Date`, `RegExp` and
  `Buffer` become plain objects of their own fields (a `Map`, `Set` or `URL` becomes `{}`, a typed
  array an object of its elements), and repeated references are dropped.

Things to know about the logfile store. All but the last apply to the SQLite store too
(it starts empty after a run that did not persist):

- **`getNode()` returns a new object** once the node has left the cache. Do not compare nodes by
  identity.
- **CPU for memory.** A query that touches every node of a type decodes those nodes, so queries that
  read every node (e.g. `createPages` listing every post) take longer than queries that read a few
  nodes each.
- In query workers, plugins that call `getNodes()` / `getNodesByType()` get arrays that load nodes
  when an element is read, in chunks and without filling the cache: plugins can keep such a list
  without reading most of it (gatsby-transformer-remark keeps every File node). The main thread,
  where nodes are created and deleted, gets plain arrays.
- The files are a cache. Only `persist()` changes the persisted state: a run that did not persist (a
  crash, Ctrl+C while sourcing) leaves the nodes of the last one that did. The cache is rebuilt when
  little-gatsby's cache is invalidated and when the format version changes.

When a store restores no nodes (before its first `persist()`, and with the SQLite store
after a run that did not persist), the plugin caches (`cache`, `getCache`) are deleted as well: they
may describe nodes that are gone, e.g. a source plugin's sync token. Plugins then transform their
nodes again too. A run's plugin cache writes become permanent when the nodes are next persisted
(also with a store without `persist()`, at the same points); what a run wrote after it last
persisted its nodes (a failed build, a crash, develop stopped during a refresh) is reverted at the
next start, so the plugin caches match the nodes that are restored. A datastore without `load()`
(e.g. a custom in-memory store) starts empty on every run while the plugin caches are kept, so
source plugins that keep a sync token in their cache can miss content. little-gatsby warns when such
a run finds the plugin caches of an earlier run. Use a store that restores its nodes or run
`gatsby clean` before each run.

### Logging (pluggable reporter)

All output of little-gatsby and its plugins goes through Gatsby's `reporter` API. Its output is
pluggable: every call becomes a log entry (`level`, `text`, structured `error` details) or an
activity event (start/update/end with status, progress and elapsed time) for one or more transports.

```ts
// gatsby-config.ts
import winston from "winston"
import { loggerTransport, jsonTransport, consoleTransport } from "gatsby/reporter"

const logger = winston.createLogger({
  transports: [new winston.transports.File({ filename: "build.log" })],
})

export default {
  reporter: [consoleTransport(), loggerTransport(logger)], // console output + a log file
}
```

- `consoleTransport()` prints Gatsby-style output and is the default. `jsonTransport()` writes one JSON
  object per line, for CI and log shippers.
- `loggerTransport(logger)` works with winston, pino, bunyan, consola, `console` or anything with
  `error`/`warn`/`info`/`debug` methods. It detects whether the logger takes the message first
  (winston, consola) or a metadata object first (pino, bunyan), or you set `style`.
- A transport is an object with `log(entry)` and optionally `activityStart/activityUpdate/activityEnd`
  and `flush()`, which runs before the process exits.
- You can also set transports with `build({ reporter })` / `develop({ reporter })`, with
  `LITTLE_GATSBY_REPORTER=./my-reporter.mjs` (a module whose default export is the transport(s)), or
  with `reporter.setTransports()`. These take precedence over gatsby-config, which only takes effect
  after the config is loaded.
- Query and render worker threads forward their output to the main thread's transports.
- Steps that run for more than 5 seconds log a progress line, at first every 5 seconds, then less
  often (at least once a minute):
  `info run page queries and build static HTML - running for 10s - 5300/8422 62% - 3 workers, 5300/8422 queries`
- With parallel query running, page queries and HTML rendering are one pipelined step. Below its line
  the build prints its parts as a timeline: worker start-up, page queries, waiting for the bundles
  (if the queries finished first) and HTML. HTML rendering starts as soon as the bundles exist,
  usually while queries still run, so its bar overlaps the queries' bar:

  ```
  success run page queries and build static HTML - 602.000s - 8422/8422 14/s - 3 workers, 8422 queries
          ├─ █------------------- persist data for the query workers - 0.400s (0%)
          ├─ -█------------------ start query workers - 1.600s (0%) - 3 workers
          ├─ --██████████████████ run page queries - 598.000s (99%) - 8422 queries, 14/s, workers busy 1650.000s in total
          └─ -------█████████████ build static HTML for pages - 402.000s (67%) - 8422 pages, 21/s, 400.000s alongside the queries, 2.000s after them, workers busy 310.000s in total
  ```

  Each part shows its wall-clock time and the busy time summed over all workers. Only parts that
  ran at the same time overlap: parts that ran one after another never share a cell of the
  timeline, however short they are. The timing breakdown at the end of the build draws its
  segments the same way, so there too "build static HTML" overlaps "run page queries" (its log
  entry has the segments in `breakdown.segments`, each with `spans`: when it ran). Transports
  receive the parts as activity end events with `parentId` set to the step's activity, `share`
  (their fraction of its time) and `span` (`[start, end]` as fractions of its time).

## How it works

```
bootstrap: config → plugins (themes, sub-plugins, Joi validation) → onPreInit → cache/datastore → onPluginInit
         → onPreBootstrap → createSchemaCustomization → sourceNodes (+ cascading onCreateNode) → stale node GC
         → schema (inference, extensions, setFieldsOnGraphQLNodeType, createResolvers)
         → createPages → createPagesStatefully (+ onCreatePage) → query extraction (oxc) → onPostBootstrap
build:     onPreBuild → static queries → dirty page queries (node dependencies of the last build)
         → ┬ Vite client + SSR builds (Rolldown)
           └ page queries (main thread, or worker threads with their own data layer)
         → HTML + page-data of changed pages (rendered by the same workers) → onPostBuild
develop:   Vite dev server (middleware mode) + module runner for SSR, page-data on demand,
           data changes → schema/pages/queries refresh → HMR event → page updates in place
```

- `graphql` tags and `graphql()` calls are compiled away. Static queries become imports of virtual modules containing
  their result, so data changes hot-reload through Vite's module graph. Page queries are removed from
  the bundle. An exported query only runs in a page component. Gatsby warns about every other file
  that exports one; little-gatsby only warns when the site imports such a file (e.g. a component
  that exports `query` where `useStaticQuery` was meant). Templates that no page uses (e.g. for a
  content type without entries in the CMS) are listed only with `--verbose`.
- The same `Root`/`AppRoot` React tree is used for SSR (build and develop) and hydration.
- Packages: [`packages/little-gatsby`](packages/little-gatsby) (CLI, Node core, Vite integration, React
  runtime, the logfile datastore), the datastore
  [`little-gatsby-datastore-sqlite`](packages/little-gatsby-datastore-sqlite),
  [`little-gatsby-wasm`](packages/little-gatsby-wasm) (`lg-data.wasm`, the Rust side of the page
  queries, and its loader),
  [`little-gatsby-redact`](packages/little-gatsby-redact) (TanStack Redact as the renderer),
  [`little-gatsby-devtools`](packages/little-gatsby-devtools) (a Vite DevTools panel that shows
  the live datastore in develop, and a CLI for stores saved on disk; see the
  [DevTools guide](docs/devtools.md)),
  [`examples/blog`](examples/blog) (TypeScript/ESM site with npm Gatsby plugins),
  [`examples/gallery`](examples/gallery) (`gatsby-plugin-image` with `GatsbyImage` and
  `StaticImage`, `gatsby-plugin-sharp`, `gatsby-transformer-sharp`),
  [`examples/benchmark`](examples/benchmark) and [`examples/benchmark-api`](examples/benchmark-api).

## Development

```bash
pnpm install
pnpm build          # build the packages (tsdown; lg-data.wasm with Rust, see below)
pnpm test           # vitest (unit + e2e builds of examples/blog and examples/gallery)
pnpm typecheck      # tsrs (TypeScript 7 in Rust)
pnpm lint           # oxlint
pnpm fmt            # oxfmt
cd examples/blog && pnpm develop
```

`pnpm build` compiles `lg-data.wasm` with `cargo` when Rust and its `wasm32-wasip1-threads` target
are installed (`rustup target add wasm32-wasip1-threads`). Without them it warns, and builds run
every page query in JS (CI requires them). The published `little-gatsby-wasm` package contains the
compiled module.

## License

MIT. Parts of the type definitions and API behaviour follow Gatsby (MIT, © gatsbyjs).
