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
[`little-gatsby-redact`](../little-gatsby-redact): smaller browser bundles and faster hydration.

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
| Node storage                    | LMDB (hard-coded)                                                                                                                                                            | **Pluggable `datastore`**: by default append-only segment files read through the OS page cache; memory and SQLite stores                                                                                                                                    |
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
query, `Head` and a layout with `useStaticQuery`. The site is in [`examples/benchmark`](../../examples/benchmark).
All builds use identical site files and content on 4-core / 15 GB Linux machines: Gatsby 5.16.1
(React 18) on Node 22.23, and little-gatsby (React 19) with its default logfile datastore on Node
22.23 and on Bun 1.4.4 (`bun --bun gatsby build`). little-gatsby's numbers are the median of 3 runs,
measured later than Gatsby's on another machine of the same type, so small differences between the
columns are within noise:

| 21,022 pages                                       | Gatsby 5.16.1 |    little-gatsby on Node |     little-gatsby on Bun |
| -------------------------------------------------- | ------------: | -----------------------: | -----------------------: |
| **Cold build** (no `.cache`, `public`)             |   **125.2 s** | **53.6 s** (2.3× faster) | **47.0 s** (2.7× faster) |
| **Warm build**, nothing changed                    |    **23.6 s** |  **5.1 s** (4.6× faster) |  **4.2 s** (5.6× faster) |
| **Warm build**, one post edited                    |    **31.0 s** |  **9.2 s** (3.4× faster) |  **7.5 s** (4.1× faster) |
| **Warm build**, post template edited (code change) |    **34.1 s** | **10.4 s** (3.3× faster) |  **7.8 s** (4.4× faster) |

Peak memory of the whole process tree (all processes and worker threads), in MB:

|                      | Gatsby PSS | Gatsby anon | Node PSS | Node anon | Bun PSS | Bun anon |
| -------------------- | ---------: | ----------: | -------: | --------: | ------: | -------: |
| Cold build           |      4,245 |       3,771 |    1,043 |       992 |   1,459 |    1,396 |
| Nothing changed      |      2,136 |       1,371 |      560 |       512 |     621 |      566 |
| One post edited      |      3,183 |       1,968 |      673 |       623 |     769 |      706 |
| Post template edited |      2,613 |       1,561 |      730 |       678 |     747 |      693 |

- **PSS** (proportional set size) splits shared pages between the processes that share them. It is the
  fairest total for Gatsby, which runs 4–5 processes and memory-maps its LMDB stores. Plain RSS
  double counts those pages: 6,382 MB for Gatsby's cold build vs 1,103 MB for little-gatsby on Node,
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
| Source & transform nodes      |                     19.1 s |                                      6.8 s |                4.8 s |
| JS + HTML renderer bundles    |    16.3 s (webpack, Babel) | 0.8 s (Rolldown, in parallel with queries) |                0.9 s |
| Page queries + page-data/HTML | 60.9 s + 9.3 s (3 workers) |              43.2 s (3 workers, pipelined) |               39.4 s |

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
query workers, on a 4-core / 15 GB machine that was slower than the one of the 20k builds above
(compare within each table). Two rounds in opposite store order; mean wall time and peak PSS of the
process tree:

| 100k posts        | Cold build |   Peak PSS | Warm build |   Peak PSS | One post edited |   Peak PSS |
| ----------------- | ---------: | ---------: | ---------: | ---------: | --------------: | ---------: |
| logfile (default) |  **318 s** | **2.3 GB** | **34.6 s** | **1.3 GB** |      **52.0 s** | **2.0 GB** |
| SQLite            |      335 s |     2.7 GB |     35.5 s |     1.5 GB |          63.2 s |     2.7 GB |

- **logfile** (the default) has the lowest peak memory in every build and the lowest mean build
  times. Against SQLite's cold and warm builds, its lead is within the spread between rounds.
- **SQLite** peaks at 17–32% more PSS than logfile (up to 11% more anonymous memory). Its cold and
  warm builds were 3–5% slower on average (within the spread between rounds), its build with one
  post edited 22% slower (19–24% per round).

On Bun 1.4.4 (the same machine, one round), the logfile store:

| 100k posts, Bun 1.4.4 | Cold build | Peak PSS | Warm build | Peak PSS | One post edited | Peak PSS |
| --------------------- | ---------: | -------: | ---------: | -------: | --------------: | -------: |
| logfile (default)     |      241 s |   2.8 GB |     21.9 s |   1.5 GB |          40.9 s |   2.5 GB |

An earlier run with 200,000 posts (210,022 pages, about 600k nodes) and on Bun, before the logfile
store existed (older code, on the same machine type: compare within this table):

| Posts | Datastore | Runtime | Cold build | Peak PSS | Warm build | Peak PSS |
| ----: | --------- | ------- | ---------: | -------: | ---------: | -------: |
|  200k | SQLite    | Node    |      546 s |   3.4 GB |     64.2 s |   2.4 GB |
|  100k | SQLite    | Bun     |      221 s |   3.2 GB |     19.9 s |   1.7 GB |

In a profile of a cold build with the logfile store and 100k posts, the datastore itself took 2.7%
of the CPU time, Markdown about half and the plugin cache (remark's ASTs in `.cache/caches-lsm`)
9% (7% in a 20k-post profile). The stores keep nodes out of memory and pay with CPU when a query
reads every node of a type (e.g. `createPages` listing every post), because they decode those nodes.

How the stores differ ([Node datastore](#node-datastore) shows how to choose one):

|                   | logfile (default)                                         | [SQLite](../little-gatsby-datastore-sqlite)                   |
| ----------------- | --------------------------------------------------------- | ------------------------------------------------------------- |
| Nodes live in     | append-only segment files, read through the OS page cache | a SQLite file                                                 |
| Query workers     | load the index, read the same files                       | read the same file                                            |
| Warm build start  | reads the index                                           | reads the index columns of every row (321 MB with 100k posts) |
| Heap per thread   | an index of about 0.3 KB per node                         | an index of about 0.3 KB per node                             |
| Native dependency | none required (msgpackr's prebuilt decoder is optional)   | – (built-in SQLite)                                           |

Memory at these sizes:

- The CLI raises the main thread's V8 heap limit (about 2 GB by default) to 75% of the machine's
  memory. `LITTLE_GATSBY_HEAP_LIMIT=<MB>` sets it, `off` keeps Node's default.
- The number of query workers depends on the free memory: each one needs about 512 MB when its
  page queries run in JS (a custom store that is not shared between threads: about 1.25 × the main
  thread's heap plus 256 MB); when they run in WASM, 256 MB to start with, then what the workers
  report once the bundles are built (1.25 × the recent peak of a worker's heap and WASM memory,
  plus 32 MB – about 75–135 MB for 20k–100k posts; on Bun 1.7 × plus 64 MB, at least 256 MB). If the configured number doesn't fit, the build uses fewer workers and says
  so.
- Worker threads (query workers and render workers) get an equal share of the free memory among
  them and the main thread as their heap limit, never less than Node's default (half the memory,
  up to 2 GB; 4 GB with 15 GB of memory or more). A limit is a ceiling, not memory set aside. A
  limit you set for Node (`--max-old-space-size` or `--max-old-space-size-percentage` in
  `NODE_OPTIONS` or the node arguments, or `LITTLE_GATSBY_HEAP_LIMIT=<MB>`) applies to every worker
  too, as in plain Node.
  `LITTLE_GATSBY_WORKER_HEAP_MB=<MB>` sets the workers' limit alone.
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
  waits for the bundles and drops its caches at the same shares of it as on Node. The budget is
  `LITTLE_GATSBY_WORKER_HEAP_MB=<MB>`, `LITTLE_GATSBY_HEAP_LIMIT=<MB>` or an equal share of the free
  memory (without Node's default as the lower bound: the budgets fit into the free memory together).
  V8's flags in `NODE_OPTIONS` don't apply. Nothing stops a heap from growing beyond its budget, and
  no worker runs out of memory on its own: when the system has no memory left, the whole build is
  killed. Fewer worker threads (`renderWorkers`) need less memory.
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
| Write all nodes + persist        |   4.4 s |   5.5 s |
| Load (warm build start)          |  0.66 s |   2.0 s |
| 100k random `getNode`            |  0.96 s |   2.5 s |
| Scan 100k `MarkdownRemark` nodes |   1.1 s |   1.6 s |
| 3 query workers loaded           |   1.1 s |   2.9 s |
| Heap after load                  | 0.09 GB | 0.08 GB |
| Memory added by 3 workers (RSS)  | 0.40 GB |  1.5 GB |

Both stores encode nodes with the same msgpackr codec with shared record structures, which decodes 2–4× faster than `v8.deserialize` and does not depend on
the runtime. (The cache does: little-gatsby's cache key includes the runtime and its major
version, so a build on Bun after Node.js, or on another Node.js major version, deletes the node
store and the plugin cache.) logfile keeps recently used nodes decoded in a two-generation cache,
SQLite in an LRU cache.

**LMDB** ([lmdb-js](https://github.com/kriszyp/lmdb-js), the store Gatsby uses) was a third
datastore package (`little-gatsby-datastore-lmdb`) and was removed: it was not faster than the
logfile store and needs a native module. In the 100k-post builds above it was 1–8% slower than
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
  once (`node generate.mjs 2000 && FAST_HASH=1 pnpm build`) and run `node datastores.mjs [--posts N]`.

### Incremental builds in Docker (buildx)

little-gatsby lays out `.cache` for caches that travel between builds as container image layers or
are synced file by file: an incremental build writes what changed into new files and rewrites only
small manifests. Files of earlier builds are only read, and deleted when they are merged or
compacted. overlayfs copies a file into the new layer when it is opened for writing, even if nothing
is written to it, so a few large files that every build touches would put the whole `.cache` into
every layer.

How `.cache` gets to the next build decides what is transferred:

| How `.cache` travels                                                                                                               | What is transferred                                         |
| ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| BuildKit cache mounts (`.cache` and `public`) on a builder that keeps them                                                         | nothing: the files stay on the builder                      |
| File-level sync: rsync, rclone, `aws s3 sync`, restic, borg                                                                        | about what the build changed                                |
| Each build stacked on the previous image (`FROM <previous image>`, then `RUN gatsby build`)                                        | each build's layer holds about what it changed              |
| `COPY --from=<previous image> /app/.cache`, a cache mount exported as an archive, `actions/cache`, `--cache-to type=registry\|gha` | all of `.cache`: a copy, an archive or a layer of all of it |

With cache mounts, mount `.cache` and `public` (`RUN --mount=type=cache,target=/app/.cache
--mount=type=cache,target=/app/public …`, copying `public` out of the mount in the same `RUN`). Like
Gatsby, little-gatsby discards a `.cache` without `public` (it deletes the nodes and plugin caches):
plugins skip work on cache hits whose results are files in `public`, e.g. remark sub-plugins writing
images and linked files there, so with a mount for `.cache` alone every build is a cold one. A cache
mount's directory always exists, so little-gatsby treats an empty `public` like a missing one:
adding or pruning the `public` mount discards the `.cache` (one cold build).

BuildKit's registry and GitHub Actions caches (`--cache-to type=registry|gha`) reuse a layer only when
its inputs did not change, and the sources of a site do, so the layer of `gatsby build` is built
again each time, without the cache: they don't carry `.cache` to the next build.

Stacked images keep every file a build replaced in the layers below it: the image grows by each
build's layer and Docker allows about 125 layers. Squash it from time to time, e.g. every 50
builds or when the image gets twice as large as `.cache` and `public` (`du -sb .cache public`): build
from the base image again and copy `.cache` and `public` of the last image in one `COPY --from`.

What incremental builds of the benchmark site change in `.cache`, measured as image layers (each
build runs in an overlayfs mount stacked on the earlier builds, with
[`cache-diff.mjs`](../../examples/benchmark/cache-diff.mjs) `--overlay`). A body edit appends to a post, a
title edit also changes the list and tag pages that show it:

| Per build, `.cache` layer                      | 3,000 posts | 20,000 posts | 100,000 posts |
| ---------------------------------------------- | ----------: | -----------: | ------------: |
| Nothing changed                                |     0.03 MB |      0.07 MB |       0.24 MB |
| One post's body edited (mean)                  |     0.14 MB |      0.31 MB |       0.98 MB |
| One post's title edited (mean)                 |     0.17 MB |      0.42 MB |       1.23 MB |
| Stack after a cold build and 11 / 7 / 5 builds |       49 MB |       320 MB |       1.57 GB |
| `.cache` after the last build                  |     47.9 MB |       318 MB |       1.57 GB |

(Measured before plugin cache values were compressed: the plugin cache was 1.06 GB of the 1.57 GB
at 100k posts, compression takes it to about half.)

A file-level sync transfers the same. `node cache-diff.mjs [--posts N] [--edits N] [--edit
post,title,tag,date] [--overlay]` in `examples/benchmark` measures them (`--overlay`: Linux, as
root). With a `.cache` of one data file for the nodes and one SQLite database for the plugin cache,
every layer held the whole `.cache` (57 MB at 3,000 posts, 348 MB at 20,000), at about the same
build times. At 100k and 400k posts, cold builds took 4–12% longer than with those single files
(sourcing reads remark's cache entries from several files) and builds with nothing changed 12–19%
longer (75 s → 84 s at 400k), with the same peak memory and a 13% smaller `.cache`.

How `.cache` is laid out:

- **Node datastore** (the default logfile store): a run appends its records to segment files of its
  own (`.cache/data/logfile/segment-*`, at most 64 MB each). Segments of earlier runs are only read,
  never written or truncated. Each `persist()` writes its index changes to a new `index-log-*` file,
  and the index snapshot is rewritten only when the log gets long. Compaction copies the live
  records of segments that are more than half garbage into the current one and deletes them, and
  merges the smallest segments when there are more than 64, copying at most 128 MB per build.
- **Plugin cache**: each build writes the entries it sets or deletes (and the caches it resets) into
  a new SQLite file (`.cache/caches-lsm/run-*.sqlite`), and `meta.sqlite` lists the files. A read
  looks into the newest file that may have the key (each thread keeps a compact hash filter per
  file). Uncommitted files are deleted by the next start: a run's writes become permanent together
  with its nodes, and query workers see each other's writes. Files are merged in size tiers at the
  end of a build (when there are more than 12, or a file is at least a quarter of the next older
  one's size), so a build sometimes rewrites a few small files and, rarely (once the plugin cache
  grew by about a quarter), the whole plugin cache. A listed file that is missing or damaged (e.g.
  a sync that stopped halfway) turns its entries and those of older files into misses, with a
  warning: plugins then do that work again.
- **Build state**: the incremental build state (`.cache/data/query-state/`, `.cache/html-state/`) is
  split into partition files of about 256 KB (at least 64 per map). A partition file is named after
  its content and written only when the content changed; a small `head.json` is written last and
  lists them. A build that stops before its head is written leaves the previous state intact.

The other small state files and the files of the SSR bundle (`.cache/page-ssr`, built next to it and
then moved in) are only written when their content changed.

The [SQLite datastore](../little-gatsby-datastore-sqlite) keeps its nodes in one database file
that changes on every build (591 MB per layer with 100k posts): use the default logfile store when
`.cache` travels as layers or is synced.

### Data from an API

The same 20,000 posts, sourced from a JSON REST API instead of Markdown files:
[`examples/benchmark-api`](../../examples/benchmark-api). A local mock API (`api-server.mjs`) serves the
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
| **Cold build**                       |     **53.6 s** |     **11.4 s** |      **11.0 s** |    **47.0 s** |    **10.4 s** |     **11.1 s** |
| **Warm build**, nothing changed      |          5.1 s |          3.8 s |           2.9 s |         4.2 s |         3.0 s |          2.5 s |
| **Warm build**, one post edited      |          9.2 s |          4.3 s |           3.7 s |         7.5 s |         3.6 s |          3.3 s |
| **Warm build**, post template edited |         10.4 s |          7.9 s |           7.1 s |         7.8 s |         6.7 s |          6.2 s |
| Peak PSS, cold build                 |       1,043 MB |         858 MB |          854 MB |      1,459 MB |        993 MB |         975 MB |
| Peak PSS, nothing changed            |         560 MB |         514 MB |          458 MB |        621 MB |        533 MB |         527 MB |

| Cold build, Node / Bun        |        Markdown | API, full sync |
| ----------------------------- | --------------: | -------------: |
| Source & transform nodes      |   6.8 s / 4.8 s |  1.1 s / 0.8 s |
| Page queries + page-data/HTML | 43.2 s / 39.4 s |  8.0 s / 7.5 s |

- **Cold builds are 4.5× (Bun) to 4.7× (Node) faster with the API.** The Markdown site spends its
  page-query time in `gatsby-transformer-remark`, which parses the Markdown and computes `html`,
  `excerpt` and `timeToRead` while the queries run. The API delivers all three. Sourcing is faster
  too: 200 requests of 100 posts and 20,000 nodes, instead of reading 20,000 files into 40,000 nodes
  (`File` and `MarkdownRemark`) with inferred frontmatter types.
- **Warm builds**: sourcing takes 1.7 s on Node in the Markdown site (it lists and stats all 20,000
  files and touches their nodes), 0.8 s with a full sync (it downloads and hashes every post, 42 MB
  of JSON) and 0.2 s with a delta sync (two requests).
- Editing one post re-runs the same **1,021** queries in all three (the post, the list and the tag
  pages). Editing the template re-renders all pages from their page-data, with no queries.
- Peak memory of cold builds is 18% lower on Node and 32% lower on Bun: half the nodes, and no
  Markdown processing in the query workers.
- Measurement setup: the API server runs in its own process, outside the measured process tree, on
  localhost. `.cache` and `public` of both sites were on the machine's disk. (On another VM, creating
  the same 42,000 files got slower with every round, 2.6 s → 14.8 s over 7 rounds, which hits the API
  site hardest because writing files is most of its build: `bench.mjs` also works with `.cache` and
  `public` on a tmpfs.)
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
logfile store, 20,000 posts, on a 4-vCPU VM (the one of the 11.4 s cold build above):

|                                      | Small, full | Small, delta | Large, full | Large, delta |
| ------------------------------------ | ----------: | -----------: | ----------: | -----------: |
| Pages                                |      21,022 |       21,022 |      21,252 |       21,252 |
| JSON a full sync downloads           |       44 MB |        44 MB |      711 MB |       711 MB |
| HTML / page-data per post page       | 3 KB / 2 KB |  3 KB / 2 KB |  38 / 37 KB |   38 / 37 KB |
| `public` (HTML + page-data)          |      125 MB |       125 MB |    1,553 MB |     1,553 MB |
| **Cold build**                       |   **9.2 s** |   **14.6 s** |  **27.6 s** |   **28.9 s** |
| **Warm build**, nothing changed      |       2.0 s |        1.6 s |       8.4 s |        1.9 s |
| **Warm build**, one post edited      |       2.5 s |        1.9 s |      10.3 s |        3.9 s |
| **Warm build**, one author edited    |           – |            – |       9.9 s |        4.4 s |
| **Warm build**, post template edited |       5.4 s |        5.1 s |      20.5 s |       14.7 s |
| Sourcing, warm builds                |   0.6–0.7 s |    0.0–0.1 s |   5.9–6.3 s |    0.0–0.1 s |
| Peak PSS, cold build                 |      739 MB |       739 MB |    2,093 MB |     2,199 MB |
| Peak PSS, nothing changed            |      423 MB |       425 MB |      585 MB |       503 MB |

- **Post pages 13–18× bigger build about 3× slower cold** (worker query rate 2,800/s → 1,200/s):
  the page-data of a post page holds its 33 KB body, and each related post adds a node to read and
  resolve.
- **Delta sync matters more with big entries**: a full sync downloads and hashes 711 MB on every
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

### Why it is faster

- Rolldown builds the client and SSR bundles in under a second, **while** page queries run.
- **Parallel query running** in worker threads, which read nodes from the same datastore file. The same workers then render
  the HTML of their pages, so query results never have to be transferred back.
- An in-memory query engine with lazily built `eq` indexes, a result cache for list queries
  (pagination, tags) and materialization of resolver fields only when filters or sorts need them.
  `in` filters use a value index of the nodes' filter values. Id lists, indexes and results are
  invalidated per node type: the page node of a `createPage` between two queries of `createPages`
  keeps the caches of every other type.
- **Page queries in WebAssembly**: the page queries of a build run in `lg-data.wasm` (Rust, in
  [`little-gatsby-wasm`](../little-gatsby-wasm)), in the query workers and in the main thread. The main
  thread builds a sealed store of the fields the queries read, from the logfile datastore's
  segment files, in one shared WebAssembly memory; each thread hands it a batch of 64 pages per call and gets
  back each page's result JSON and dependencies, byte for byte what the JS path writes. Queries it
  can't run (custom resolvers, `SitePage`, filters and sorts on nested fields, …) and other
  datastores run in JS. With 400k posts a cold build peaked at 1.81–1.83 GB instead of 2.7–3.1 GB
  and took 161–163 s instead of 184–189 s. `LITTLE_GATSBY_WASM_DATA=0` runs every page query in JS,
  `=verify` runs both and compares them (debugging aids, see
  [the architecture notes](../../docs/architecture-wasm-data.md)).
- Plugin caches live in SQLite files (one per build, merged in size tiers) shared by the main
  process and all workers (like Gatsby's LMDB cache, but built into the runtime). Values of 1 KB or more are stored zstd-compressed (the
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
  Pages with an unchanged query are rendered from their existing `page-data.json`. The build hash is
  derived from the client manifest, so bundles are deterministic.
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
about the peer dependency, Bun skips the install scripts. Yarn 4 needs the version in the alias:
`yarn add gatsby@npm:little-gatsby@^0.1.0`.

(pnpm workspaces: `"gatsby": "workspace:little-gatsby@*"`, see [`examples/blog`](../../examples/blog).)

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
gatsby build    [--prefix-paths]        # static build into public/
gatsby serve    [-p port]               # serve public/ (client-only routes + 404 pages)
gatsby clean                            # delete .cache and public
```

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
`registerServiceWorker` + `onServiceWorker*`.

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
- **Babel APIs** are accepted and have no effect, except `babel-plugin-styled-components` (e.g. from
  `gatsby-plugin-styled-components`): its options drive Oxc's styled-components transform, with stable
  component ids always on so dev SSR and the browser generate the same class names.
- **CommonJS `gatsby-browser`/`gatsby-ssr` files** and CJS npm plugins are converted for Vite's dev
  server. `require("./global.css")` works.
- **JSX in `.js` files** works as in Gatsby, in the site and in the packages of its plugins (which get the
  site's transforms, like Gatsby compiles the packages that use gatsby).
- **Hydration mismatches** in develop are printed in the terminal (page path, message, component stack),
  not only in the browser console – including React 18's attribute warnings (e.g. `className did not
  match`), which React does not repair: the DOM keeps the server value.
- **`<html>`/`<body>` inside `Head`** compile to `HtmlAttributes`/`BodyAttributes`, because React 19 treats them
  as document singletons (and React 18 can't render them inside a `Head` either).
- **`Head` on React 18** works like Gatsby 5: on the server the `Head` export is rendered on its own
  (with the same wrappers and contexts as the page) into `<head>`, with `data-gatsby-head` markers; in
  the browser it renders into a detached element and is synced into `<head>` in the same commit as the
  page. Unlike React 19, scripts and styles of a `Head` export end up in `<head>` too.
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
- Plugins that depend on webpack/Babel internals, e.g. `gatsby-plugin-image`'s `StaticImage` Babel
  transform. `GatsbyImage` with `gatsby-transformer-sharp` data is untested.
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
}
export default config
```

Plugins can extend the Vite config with the `onCreateViteConfig({ stage, getConfig })` Node API. It
returns a partial config that gets merged.

`renderer` names what turns the React elements into HTML and DOM, instead of react-dom: the value a
renderer package's function returns, such as `redact()` from
[`little-gatsby-redact`](../little-gatsby-redact). The renderer interface (`Renderer`, `RendererServer`,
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
- Records go to segment files (`segment-*`, at most 64 MB each); a run appends only to segments it
  creates, so the files of earlier runs are only read (see "Incremental builds in Docker").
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

Options: `dir` (directory of the segment and index files, default `<cacheDir>/data/logfile`),
`cacheSize` (decoded nodes per thread).

`new LogFileDataStore({ dir, readonly: true })` opens a store without changing its files, and writes
throw (experimental); [`little-gatsby-devtools`](../little-gatsby-devtools) uses it.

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
  the bundle.
- The same `Root`/`AppRoot` React tree is used for SSR (build and develop) and hydration.
- Packages: [`packages/little-gatsby`](.) (CLI, Node core, Vite integration, React
  runtime, the logfile datastore), the datastore
  [`little-gatsby-datastore-sqlite`](../little-gatsby-datastore-sqlite),
  [`little-gatsby-wasm`](../little-gatsby-wasm) (`lg-data.wasm`, the Rust side of the page
  queries, and its loader),
  [`little-gatsby-redact`](../little-gatsby-redact) (TanStack Redact as the renderer),
  [`little-gatsby-devtools`](../little-gatsby-devtools) (a Vite DevTools panel that shows
  the live datastore in develop, and a CLI for stores saved on disk; see the
  [DevTools guide](../../docs/devtools.md)),
  [`examples/blog`](../../examples/blog) (TypeScript/ESM site with npm Gatsby plugins),
  [`examples/benchmark`](../../examples/benchmark) and [`examples/benchmark-api`](../../examples/benchmark-api).

## Development

```bash
pnpm install
pnpm build          # build the packages (tsdown; lg-data.wasm with Rust, see below)
pnpm test           # vitest (unit + e2e build of examples/blog)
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
