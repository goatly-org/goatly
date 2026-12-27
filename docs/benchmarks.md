# Benchmarks

The builds behind the numbers in the [README](../README.md#performance), with their setup and how to
run them yourself.

## Summary

| Benchmark                                           | What it shows                                                    | Result                                                                     |
| --------------------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------- |
| [The Markdown site](#the-markdown-site)             | 20,000 posts with gatsby-transformer-remark, against Gatsby      | Cold build: 125.2 s with Gatsby, 44.2 s with goatly on Node, 35.7 s on Bun |
| [Large sites](#large-sites-100k-pages)              | The same site with 100,000 posts, by datastore                   | Cold build: 274 s with 1.8 GB of memory on Node, 198 s on Bun              |
| [Data from an API](#data-from-an-api)               | The same posts from a REST API instead of Markdown files         | Cold build: 11.7 s on Node, 8.4 s on Bun                                   |
| [Data from a GraphQL API](#data-from-a-graphql-api) | A site with nine content types, before and after an optimization | 98,862 pages in 54.4 s on Node                                             |
| [Little memory](#little-memory-the-adaptive-pool)   | The same site in containers of 1–4 GB                            | 30,000 pages in 24–30 s with 1 GB                                          |
| [Page queries](#page-queries)                       | The query engine alone                                           | 50,001 pages in 7.4 s on Node                                              |
| [Install size](#install-size)                       | `npm install` of Gatsby and goatly                               | 1,340 packages and 447 MB with Gatsby, 47 and 58 MB with goatly            |

How real sites build, release by release, is in
[goatly-monitor](https://goatly-org.github.io/goatly-monitor/). Which datastore fits a site is in
[Choosing a node datastore](datastores.md).

**How to read the numbers:**

- The machines are Linux VMs with 4 cores and 15 or 16 GB. They differ in speed, so compare within a
  table and not across tables.
- PSS (proportional set size) is the memory of all processes, where shared pages are split between
  the processes that share them.
- A cold build has no `.cache` and no `public`. A warm build has those of the build before.

**The sites:** [`examples/benchmark`](../examples/benchmark) (Markdown),
[`examples/benchmark-api`](../examples/benchmark-api) (REST API), and
[`examples/benchmark-graphql`](../examples/benchmark-graphql) (GraphQL API).

## The Markdown site

20,000 Markdown posts with `gatsby-source-filesystem` and `gatsby-transformer-remark`. That makes
21,022 pages: posts, 1,001 paginated list pages, 20 tag pages, and 404. Each page has a page query,
`Head`, and a layout with `useStaticQuery`.

The newest run, with the published goatly 0.4.0 on 13 December 2026 (the median of 10 runs):

| 21,022 pages                                       | Gatsby 5.16.1 |           goatly on Node |            goatly on Bun |
| -------------------------------------------------- | ------------: | -----------------------: | -----------------------: |
| **Cold build** (no `.cache`, `public`)             |   **125.2 s** | **44.2 s** (2.8× faster) | **35.7 s** (3.5× faster) |
| **Warm build**, nothing changed                    |    **23.6 s** |  **4.3 s** (5.4× faster) |  **3.1 s** (7.7× faster) |
| **Warm build**, one post edited                    |    **31.0 s** |  **7.7 s** (4.0× faster) |  **6.0 s** (5.1× faster) |
| **Warm build**, post template edited (code change) |    **34.1 s** |  **6.3 s** (5.4× faster) |  **5.2 s** (6.6× faster) |
| Peak memory (PSS) of the cold build                |      4,245 MB |                 1,579 MB |                 1,592 MB |

**Setup:** identical site files and content on 4-core / 15 GB Linux machines. Gatsby 5.16.1 (React 18) runs on Node 22.23. goatly (React 19) uses its default logfile datastore, on Node 22.23 and on
Bun 1.4.4 (`bun --bun gatsby build`), with `.cache` and `public` on a tmpfs. goatly's numbers were
measured later than Gatsby's, on another machine of the same type, so small differences between the
columns are within noise.

**What a warm build does:**

- **One post edited:** both run **1,021** queries again (the post, and the list and tag pages that
  depend on all `MarkdownRemark` nodes). Both write only that one page's HTML, because the other
  results did not change.
- **Template edited:** goatly renders all pages again from their page-data, with no queries. Gatsby
  renders only the 20,000 pages that use the template, and stitches script tags into the existing
  HTML. goatly is still faster.

### Memory and phases of each build

These are from an earlier version of goatly, against the same Gatsby builds (the median of 3 runs):

| 21,022 pages                                       | Gatsby 5.16.1 |           goatly on Node |            goatly on Bun |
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

- **PSS** is the fairest total for Gatsby, which runs 4–5 processes and memory-maps its LMDB stores.
  Plain RSS counts those pages twice: 6,382 MB for Gatsby's cold build, against 1,092 MB for goatly
  on Node, which is a single process with worker threads.
- **anon** is anonymous memory (heap, stacks): RSS minus memory-mapped files.

Where the time of a cold build goes:

| Phase                         |                     Gatsby |                             goatly on Node | goatly on Bun |
| ----------------------------- | -------------------------: | -----------------------------------------: | ------------: |
| Source & transform nodes      |                     19.1 s |                                      7.2 s |         4.5 s |
| JS + HTML renderer bundles    |    16.3 s (webpack, Babel) | 0.8 s (Rolldown, in parallel with queries) |         0.8 s |
| Page queries + page-data/HTML | 60.9 s + 9.3 s (3 workers) |              49.5 s (3 workers, pipelined) |        37.2 s |

Page query time is mostly `gatsby-transformer-remark` parsing Markdown (micromark), about 60% of the
CPU time. goatly's query engine and graphql-js take about 3%.

### Notes on the Markdown site

**`fastHash`.** All runs use `gatsby-source-filesystem`'s `fastHash: true` (`FAST_HASH=1`). With the
default config, Gatsby got stuck while sourcing the 20k files: `gatsby-core-utils` starts one
hash-wasm instance per file, which exhausts the process's memory mappings. (It was still sourcing
after 15 minutes, with 125 TB of reserved virtual memory.) goatly replaces that module with native
`node:crypto`, which gives identical digests, and builds the default config cold in about 54 s.

**Reproduce:**

```bash
cd examples/benchmark
node generate.mjs 20000
FAST_HASH=1 pnpm build
```

- `node measure.mjs [--json out.json] -- <command>` reports the wall time and the peak RSS, PSS, and
  anonymous memory of a command and all of its child processes. It samples `/proc` every 100 ms and
  works on Linux only.
- goatly's numbers come from `cd examples/benchmark-api && node bench.mjs --posts 20000 --runs 3
  --sites markdown,api,api-delta` (and `--runtime bun`), which runs these four builds through
  `measure.mjs`.
- Gatsby's come from `node measure.mjs -- node node_modules/gatsby/cli.js build` on a quiet machine.

## Large sites (100k+ pages)

The same benchmark site with 100,000 posts (105,022 pages, 300k nodes), with each datastore:

| 100k posts        | Cold build |   Peak PSS | Warm build |   Peak PSS | One post edited |   Peak PSS |
| ----------------- | ---------: | ---------: | ---------: | ---------: | --------------: | ---------: |
| logfile (default) |  **274 s** | **1.8 GB** | **21.3 s** | **1.2 GB** |      **31.4 s** | **1.5 GB** |
| SQLite            |      274 s |     2.2 GB |     24.4 s |     1.5 GB |          38.6 s |     2.1 GB |

**Setup:** Node 22.23 with 3 query workers, on the machine of the 20k builds above (`.cache` and
`public` on a tmpfs). Two rounds in opposite store order; the mean wall time and the peak PSS of the
process tree.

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
of the CPU time, Markdown about half and the plugin cache (remark's ASTs in `.cache/caches-lsm`) 9%
(7% in a 20k-post profile). The stores keep nodes out of memory and pay with CPU when a query reads
every node of a type (e.g. `createPages` listing every post), because they decode those nodes.

More about builds of this size:

- [Choosing a node datastore](datastores.md): the stores compared by their operations, and in Docker
  builds.
- [Memory and the worker pool](architecture-memory.md): how query workers follow the free memory,
  and the settings.
- [Decision: writing the pages](decisions-writing-pages.md): how the build writes hundreds of
  thousands of files.

### Limits that large sites hit

What goatly does about them:

- **inotify watches** (`ENOSPC`): `gatsby-source-filesystem` starts a chokidar watcher even in
  `gatsby build`. During builds plugins get a chokidar that only lists files
  (`GOATLY_BUILD_FILE_WATCHERS=true` restores real watchers).
- **Open files** (`EMFILE`): `loadNodeContent` reads at most 256 files at a time, instead of
  `gatsby-transformer-remark` opening all of them at once.
- **Warm builds** with the logfile and SQLite stores don't decode every node. Node changes that
  actions recorded are applied to the previous build's node digests. Inference results of unchanged
  node types are reused. Unchanged nodes and pages are only touched, because the lazy stores answer
  from their digest indexes. Stale nodes are found through the store's indexes.

**Reproduce:**

```bash
cd examples/benchmark
node generate.mjs 100000
FAST_HASH=1 node measure.mjs -- node ../../packages/goatly/bin/goatly.js build # DATASTORE=sqlite: the SQLite store
```

For the store operations, build the site once with its SitePage nodes in the store:

```bash
node generate.mjs 2000
GOATLY_LAZY_SITE_PAGE_NODES=false FAST_HASH=1 pnpm build
node datastores.mjs # --posts N
```

## Data from an API

The same 20,000 posts, sourced from a JSON REST API instead of Markdown files:
[`examples/benchmark-api`](../examples/benchmark-api). A local mock API (`api-server.mjs`) serves
the posts like a headless CMS: 100 per request, with the body as HTML and an `excerpt` and
`readingTime`. `sourceNodes` fetches them (8 requests at a time) and creates `Post` nodes with an
explicit schema (`@dontInfer`). Templates, layout, and pages are the same as in the Markdown site,
and every page renders the same HTML.

The site sources in one of two ways:

- **full sync** (`API_SYNC=full`, the default): every build fetches all posts, like the
  `sourceNodes` in Gatsby's "sourcing from an API" docs. Nodes with an unchanged `contentDigest` are
  only touched.
- **delta sync** (`API_SYNC=delta`): warm builds fetch only the posts changed since the last sync,
  plus the list of ids to delete removed posts, like the delta syncs of CMS source plugins. The
  other nodes are kept with `enableStatefulSourceNodes`.

Both sites measured one after the other with the default logfile store, median of 3 runs, on the
machine of goatly's numbers above (the Markdown columns are the same runs):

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

**Setup:** the API server runs in its own process, outside the measured process tree, on localhost.
`.cache` and `public` of both sites were on a tmpfs. (On the machine's disk, cold builds got slower
with every run, the API site's on Node 11.3 s → 15.1 s → 19.0 s. On another VM, creating the same
42,000 files got slower with every round, 2.6 s → 14.8 s over 7 rounds. This hits the API site
hardest, because writing files is most of its build.)

**Reproduce:**

```bash
cd examples/benchmark-api
node bench.mjs --posts 20000 --runs 3 --sites markdown,api,api-delta
```

It generates the posts for both sites, starts the API, runs the four builds per site through
`measure.mjs`, undoes its edits, and prints these tables. Add `--runtime bun` for Bun, or
`--datastore sqlite` for the SQLite store. Without `--sites` it benchmarks the two API sites only.

### Bigger pages: the large profile

CMS entries are often much bigger than these posts, and they reference each other. With `--profile
large`:

- Every post has 20 extra sections (about 33 KB of HTML instead of 2 KB), an author, 1–2 categories,
  up to 6 related posts, 8 images, and SEO fields.
- The 200 authors and 30 categories are API collections of their own. Posts reference them by node
  id with `@link`, as CMS source plugins create them.
- Post pages render the byline, images, and related posts (title, excerpt, date, and author of
  each). List pages show each post's author. There are author and category pages (posts filtered by
  a linked field).

One run of each profile on Node with the default logfile store, 20,000 posts, on the machine of the
11.7 s cold build above (`.cache` and `public` on a tmpfs):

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
- **Incremental queries** ran on the main thread at 130–150/s at first, against 1,400–1,900/s for
  the 1,021 of the small profile. The changes this profile led to took the query step of a post edit
  from 8.0 s to about 1.1 s and halved the peak memory of warm builds: [Decisions: incremental
  queries on referenced content](decisions-incremental-queries.md).
- **Editing the template** renders all 21,252 pages again from their page-data: 1.5 GB read and
  written.

**Reproduce:** `cd examples/benchmark-api && node bench.mjs --posts 20000 --profile large` (and
`--profile small`). It also reports the output sizes, the sourcing time, and the number of page
queries per scenario.

| Option                           | What it does                                                                                                                                                   |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--sections <n>`                 | Changes the size of the bodies.                                                                                                                                |
| `--latency <ms>`                 | Delays every API response, like a remote CMS.                                                                                                                  |
| `--sites markdown,api,api-delta` | Adds the Markdown site with the same bodies. The references, images, and author and category pages are API-only, so it has fewer pages and no author scenario. |

## Data from a GraphQL API

A site sourced the way a source plugin built with
[gatsby-graphql-source-toolkit](https://github.com/gatsbyjs/gatsby-graphql-toolkit) does it:
[`examples/benchmark-graphql`](../examples/benchmark-graphql).

- **The API:** a local GraphQL server (`remote/server.mjs`) plays a headless CMS with nine node
  types: articles, products, reviews, landing pages built from blocks, and the authors, categories,
  tags, brands, and assets they reference.
- **Sourcing:** `gatsby-node.mjs` reads the API's schema, pages through a list query per type (10
  requests at a time), and creates the nodes. The Gatsby types are built from the API's schema, not
  inferred.
- **References** are stored as `{ remoteTypeName, remoteId }` and resolved when a query reads them,
  by a resolver that calls `nodeModel.getNodeById` or `getNodesByIds`, not by `@link`.
- **The pages:** articles (60%), products with their reviews (30%), landing pages (5%), and author,
  category, tag, brand, and paginated list pages.

### Before and after the garbage collection changes

This is the site the changes in [The cost of garbage
collection](architecture-memory.md#the-cost-of-garbage-collection) were measured on. Cold builds on
Node 22.23 with 3 query workers on a 4-core / 16 GB machine, `.cache` and `public` on a tmpfs, the
API in its own process; before and after in turn, the median of 3 builds each:

| Cold build, Node                        | 30,000 pages, before |            after | 98,862 pages, before |             after |
| --------------------------------------- | -------------------: | ---------------: | -------------------: | ----------------: |
| Whole build                             |               22.6 s |    17.8 s (−21%) |               78.3 s |     54.4 s (−30%) |
| Source nodes                            |                6.6 s |            6.7 s |               23.7 s |            23.8 s |
| Page queries + page-data/HTML           |               14.2 s | **9.6 s** (−32%) |               46.6 s | **27.3 s** (−41%) |
| Pages per second                        |                2,090 |            3,090 |                2,120 |             3,620 |
| CPU time, all threads                   |               56.3 s |    39.4 s (−30%) |              186.4 s |    109.3 s (−41%) |
| …of V8's collector and compiler threads |               17.6 s |     9.7 s (−45%) |               55.3 s |     19.9 s (−64%) |
| Peak RSS                                |             1,534 MB |   1,400 MB (−9%) |             2,672 MB |   1,985 MB (−26%) |

On Bun 1.4.4, where the settings of V8's heaps don't apply (the 30,000 pages: median of 3; the
98,862: of 2):

| Cold build, Bun               | 30,000 pages, before |         after | 98,862 pages, before |          after |
| ----------------------------- | -------------------: | ------------: | -------------------: | -------------: |
| Whole build                   |               20.9 s | 18.8 s (−10%) |               71.8 s |  62.7 s (−13%) |
| Page queries + page-data/HTML |               12.6 s | 10.7 s (−15%) |               39.8 s |  33.0 s (−17%) |
| CPU time, all threads         |               49.7 s | 44.3 s (−11%) |              154.7 s | 132.5 s (−14%) |
| Peak RSS                      |             1,498 MB |      1,463 MB |             2,487 MB |       2,403 MB |

The REST site with the large profile above (21,252 pages), the same way: the step took 9.6 s instead
of 11.7 s on Node (−18%, CPU time −16%) and 9.4 s instead of 10.1 s on Bun (−7%). Its queries
resolve references with `@link`, which never tracked inline objects; what it gains on Node are the
larger young generation and the heap growth, for more memory while there is plenty: 1.5 GB of peak
RSS instead of 1.2 GB with 13 GB free.

**With fewer CPUs** than the machine has, or other processes on them (the whole build of the 30,000
pages; median of 2 or 3 builds each, Bun under load: one build each). With 2 CPUs a build this large
now starts two workers instead of building in the main thread alone (see [Builds on 2
CPUs](architecture-memory.md#builds-on-2-cpus)):

| 30,000 pages, whole build                    | Node, before |         after | Bun, before |         after |
| -------------------------------------------- | -----------: | ------------: | ----------: | ------------: |
| 4 other processes spin on the 4 CPUs         |       37.3 s | 29.1 s (−22%) |      35.3 s | 30.0 s (−15%) |
| 2 CPUs (CPU affinity)                        |       35.0 s | 23.4 s (−33%) |      30.7 s | 25.0 s (−19%) |
| 2 CPUs (CPU quota of the cgroup)             |       33.3 s | 23.5 s (−29%) |             |               |
| 2 CPUs, the REST site (21,252 pages)         |       31.7 s | 23.3 s (−27%) |             |               |
| 2 CPUs, 1,496 pages (main thread, as before) |       2.52 s |        2.47 s |             |               |

**With little memory:** the build in a memory cgroup with a limit, `.cache` and `public` on disk
(their page cache counts, too). Every build finished, and the kernel killed none (`oom_kill` of the
cgroup stayed 0); the adaptive pool ran 1–3 workers. One build each, where not said otherwise:

| Whole build                                                           | Node, before |          after | Bun, before |         after |
| --------------------------------------------------------------------- | -----------: | -------------: | ----------: | ------------: |
| 98,862 pages, 3 GB                                                    |       89.1 s |  77.8 s (−13%) |     100.4 s | 87.0 s (−13%) |
| 98,862 pages, 2 GB                                                    |      134.8 s | 104.0 s (−23%) |             |               |
| 98,862 pages, 6 GB of which another process holds 3.5 GB              |      132.3 s | 109.4 s (−17%) |     127.1 s |       129.4 s |
| 98,862 pages, 6 GB; another process takes 3.5 GB after 35 s, for 40 s |      107.4 s |  89.7 s (−16%) |     102.0 s |       100.1 s |
| 30,000 pages, 1 GB (median of 3)                                      |       44.3 s |   41.5 s (−6%) |             |               |
| 30,000 pages, 2 GB and 2 CPUs (median of 2)                           |       37.1 s |   34.3 s (−7%) |             |               |

Under a limit the workers get V8's default young generation and heap growth – what is left is what a
build no longer allocates. The 1,496 pages of the smallest profile build as fast as before (2.3 s on
Node and Bun, with 3 workers).

**Reproduce:** `cd examples/benchmark-graphql && PAGES=100000 node remote/server.mjs &` and `pnpm
build`. `GRAPHQL_URL` names another API, and `API_LATENCY_MS` delays its answers.

### Heavy pages: the large profile

`PROFILE=large` (for the API and for the build) turns the site into a content-heavy one.
`PAGES=20000` makes 19,933 pages and 1.7 GB of output.

**The entries are bigger:** long-form articles (41 KB of JSON each instead of 10 KB) with a gallery,
8 related articles, and up to 6 tags; products with 40 specs and 4–12 variants; and longer reviews.

**Some pages read far more than their own entry:**

| Page                       | What it reads                                                                                             | Output                               |
| -------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| Every article page         | The 6 newest articles that share one of its tags (a filter on a list of references and a sort, per page). | 45 KB of HTML and 44 KB of page-data |
| `/search/`                 | An index of every article and product.                                                                    | An index of 6.2 MB                   |
| `/archive/<year>/<month>/` | The articles of a month.                                                                                  |                                      |
| `/feeds/<category>/`       | The newest 100 articles of a category, with their full text.                                              | 3.7 MB of HTML and of page-data      |

The pages that read the most are built last, because what lists entries follows the entries, as in
most sites. So the build's memory doubles within its last seconds: with 3 query workers and no limit
it holds 2.0 GB until then, and 4.4 GB seven seconds later. In a container, that is what the
[adaptive pool](architecture-memory.md#the-adaptive-pool) has to answer in time.

**Reproduce:** `cd examples/benchmark-graphql && PROFILE=large PAGES=20000 node remote/server.mjs &`
and `PROFILE=large pnpm build`.

### Little memory: the adaptive pool

What the [adaptive pool](architecture-memory.md#the-adaptive-pool) makes of the memory of a
container, before and after the rewrite of its governor (the rules by which it sets the workers'
budgets and starts, retires, and stops workers).

**Setup:** cold builds in a memory cgroup on a 4-core / 16 GB VM, Node 22.23, at most 3 query
workers. `.cache` and `public` are on a disk that is rate limited, and their page cache counts, too.
The same build varies by several seconds, so the ranges of 2–5 builds are given where there are that
many, else one build. No build was killed, and no worker ran out of memory in any of them (the
cgroup's `oom_kill` stayed 0).

| Whole build                                                            |               Before |                After |
| ---------------------------------------------------------------------- | -------------------: | -------------------: |
| 30,000 pages, 1 GB (5 builds each)                                     |    30–41 s, 1 worker | 24–30 s, 1–3 workers |
| 30,000 pages, 2 GB (3 builds each)                                     |    39–42 s, 1 worker | 24–31 s, 1–3 workers |
| 30,000 pages, 3 GB; another process takes 1.2 GB after 6 s             |     31.2 s, 1 worker |    19.2 s, 3 workers |
| 30,000 pages, 2 GB, Bun 1.4.4                                          |                      |  23.2 s, 1–3 workers |
| Large profile (19,933 pages), 2 GB (3 builds each)                     |    80–85 s, 1 worker | 55–60 s, 1–3 workers |
| Large profile, 3 GB (3 builds each)                                    | 53–59 s, 1–2 workers | 45–53 s, 1–3 workers |
| Large profile, 4 GB; another process takes 1.5 GB after 25 s, for 30 s |  71.6 s, 1–3 workers |  59.3 s, 1–3 workers |
| Large profile, no limit                                                |    46.4 s, 3 workers |    47.7 s, 3 workers |
| Large profile, 3 GB, Bun 1.4.4                                         |                      |  48.6 s, 1–3 workers |
| [Markdown site](#the-markdown-site) (21,022 pages), 1 GB               |     89.4 s, 1 worker |  44.3 s, 1–3 workers |
| Markdown site, 1.5 GB                                                  |     79.8 s, 1 worker |  39.0 s, 1–3 workers |

- **Before**, a container of 1–2 GB stayed with the one worker its build started with. **Now** a
  worker tells what its heap has to hold without its caches, and a new worker's seat is that plus
  what a worker was measured to take beside its heap: the first build of the 30,000 pages in 1 GB
  starts one worker and adds two after 1.5 s, with budgets of 128 MB each.
- **The workers a build starts with** are those whose seats fit when they start – after the main
  thread collected the garbage of sourcing (the large profile: 1.1 GB in use before, 0.2 GB after),
  so in 3 GB all three start at once.
- **A first build doesn't know what a worker needs** and plans with 512 MB, so it starts fewer
  workers than fit; a later build starts with what the last one learned (`.cache/worker-need.json`:
  170–190 MB for the 30,000 pages, about 120 MB for the Markdown site, 380–470 MB for the large
  profile in 2–3 GB, whose last pages need the most – less when every worker had to drop its caches:
  48 MB in one build of the 30,000 pages in 1 GB).
- **While another process takes memory**, budgets go down first: with 1.5 GB of 4 GB taken, the
  three workers of the large profile kept building, with budgets of 192 MB instead of 832 MB (they
  dropped their caches three times).
- **The heavy pages at the end** of the large profile take memory faster than budgets answer (the
  build's own memory grows by 100–300 MB per second, mostly beside the workers' heaps): there the
  pool stops workers at once, and their pages are built again – one or two of three in 2–3 GB. In
  two of five builds in 2 GB it stopped all three (less than 90 MB were free), and the main thread
  built the last 63 and 73 pages.
- Without a limit the pool starts 3 workers and changes nothing, before as after.
- A warm build that only renders (a template changed) doesn't use the adaptive pool: its render
  workers are planned once, when rendering starts. That plan changed after the governor's rewrite
  (the builds before it here are builds with the new governor): what the main thread still held
  counted as memory in use, and now, when more workers would fit without it, the main thread first
  drops its caches and collects its garbage. The large profile renders with 2 workers in 2 GB where
  the main thread rendered alone (the whole build 28–31 s instead of 37–40 s), and with 3 instead of
  2 in 3 GB. The 30,000 pages: the main thread alone in 1 GB (no worker fits beside it) and 2
  workers in 2 GB, before as after – 3 in 2.25 GB, where it was 2 or 3 before.

## Page queries

The page queries alone, without bundling and rendering: every page of the API site's large profile
(posts by id with `@link`ed authors, categories and 6 related posts, `@dateformat`, list pages, and
tag, author and category pages that filter all posts), run the way a query worker runs them, with
the default logfile store.

"Before" is the code before the [compiled query
execution](architecture-build-pipeline.md#compiled-query-execution) (cccf823), "after" the code of
this measurement: medians of interleaved runs (5, 3, and 2 invocations of 3 runs each) on a 4-core /
15 GB Linux VM that ran this benchmark slower than the builds above.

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
digest of them). In a build, the query workers render the pages of each batch right after querying
it, so the "run page queries" step also contains rendering; its line shows the workers' query time
(`workers busy … in total`).

**Reproduce:** `node examples/benchmark-api/query-bench.mjs --pages 50000` (and `bun …`; `--dist
<dir>` measures another build of goatly).

## Install size

A fresh `npm install` into an empty project (`npm init -y`), with `react@18` and `react-dom@18`. The
chart in the [README](../README.md) shows the newest run, of 25 December 2026:

|                    | Gatsby 5.16.2 | goatly 0.5.0 |
| ------------------ | ------------: | -----------: |
| Packages installed |         1,340 |           47 |
| Size               |        447 MB |        58 MB |
| Vulnerabilities    |            56 |            0 |

The run with all the details is of 7 December 2026, with npm 10.9 on Node 22.23 (Linux x64) and
goatly 0.3.1:

|                                            |                                                       Gatsby 5.16.1 |       goatly 0.3.1 |
| ------------------------------------------ | ------------------------------------------------------------------: | -----------------: |
| Packages installed                         |                                                               1,343 |     50 (27× fewer) |
| Files in `node_modules`                    |                                                              59,630 |              1,888 |
| Size of `node_modules` (sum of file sizes) |                                                              442 MB | 53 MB (8× smaller) |
| Disk usage of `node_modules` (`du`)        |                                                              663 MB |              59 MB |
| `npm audit`                                | 64 vulnerabilities (30 high, 28 moderate, 6 low) from 26 advisories |                  0 |

- **The largest parts of Gatsby:** 31 `@parcel` packages (189 MB, 158 MB of them
  `@parcel/transformer-js`), TypeScript's native binary (28 MB), sharp (18 MB), `gatsby` itself (14
  MB), and Babel (13 MB).
- **The largest parts of goatly:** the Rolldown binary (22 MB), lightningcss (10 MB), and react-dom
  (4.5 MB). Native binaries are installed for the platform only, so the sizes differ a little on
  macOS and Windows.
- **Gatsby's vulnerable packages** include lodash, path-to-regexp, serialize-javascript, sharp,
  webpack-dev-middleware, and the GraphQL Code Generator and graphql-tools packages.
- **Gatsby's numbers change without a new release,** because its dependency ranges resolve to newer
  versions, and advisories are published over time. On 29 November 2026 the same Gatsby 5.16.1 had
  1,345 packages, 443 MB, and 46 vulnerabilities from 24 advisories. (goatly 0.1.1, packed from this
  repository with the `@goatly/wasm` package it depended on then, had 51 packages and 53 MB.)

**Reproduce**, each in an empty folder:

```bash
npm init -y && npm install gatsby@5.16.1 react@18 react-dom@18 && npm audit
npm init -y && npm install goatly@0.3.1 react@18 react-dom@18 && npm audit
```

The package count is npm's `added … packages`. The sizes are the sum of the file sizes in
`node_modules` (1 MB is 1,000,000 bytes), and `du -sB1 node_modules`. `node scripts/install-size.mjs`
measures the latest versions and writes the numbers of the newest run here and to the chart.
