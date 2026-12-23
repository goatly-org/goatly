# Decision: one query engine, in JS

Every GraphQL query runs in one engine, written in JS: page and static queries, the `graphql` of
`createPages`, GraphiQL, and `nodeModel`. The engine is graphql-js plus the compiled plans of
`query/execute.ts` and `schema/query-engine.ts`.

The releases tagged 0.1.1 and 0.1.2 also had a Rust/WebAssembly side for page queries
(`@goatly/wasm`, #122). It was removed (#169) instead of being extended to every query (#165,
closed).

**Why, in short:**

- Every query in Rust was slower than the hybrid and little faster than JS, because resolvers are JS
  functions.
- The hybrid was the fastest, but few sites reach its Rust side, and it needs two engines that have
  to agree.
- The price: cold builds of an API site whose page queries all ran in Rust are 12–24% slower than
  with the hybrid.

This page has the measurements of the three options:

- [The options](#the-options)
- [Why not every query in Rust](#why-not-every-query-in-rust)
- [Why not keep the hybrid](#why-not-keep-the-hybrid)
- [What it costs](#what-it-costs)
- [Measurements](#measurements)
- [Where the JS engine has headroom](#where-the-js-engine-has-headroom)

Cold build of the [API site](benchmarks.md#bigger-pages-the-large-profile) with 21,252 pages
(seconds, lower is better):

```mermaid
xychart-beta
  x-axis ["hybrid", "all Rust", "all JS"]
  y-axis "seconds" 0 --> 25
  bar [18.5, 20.8, 22.9]
```

## The options

|                          | Hybrid (0.1.2, ab5fe0b)                                                                                                                    | All Rust (#165, dfa5330)                                                            | All JS (#169, f6b199f)    |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- | ------------------------- |
| Where queries run        | page queries that lower to a plan: in `goatly-data.wasm`, in batches against one sealed store shared by all threads; everything else in JS | every query in `goatly-engine.wasm`, with a call into JS per field for JS resolvers | every query in JS         |
| Query code               | 5,497 lines of Rust, 9,982 of TypeScript                                                                                                   | 9,008 lines of Rust, 7,848 of TypeScript                                            | 7,666 lines of TypeScript |
| Kept in parity with      | the JS engine, for every query it runs                                                                                                     | V8, graphql-js and msgpackr                                                         | nothing                   |
| When the Rust side fails | the query runs in JS (an off switch and a verify mode)                                                                                     | nothing to fall back on                                                             | no Rust side              |
| Building goatly needs    | Rust and `wasm32-wasip1-threads`                                                                                                           | Rust and `wasm32-wasip1-threads`                                                    | Node.js                   |

(Query code: the crate's `src`, the loader of `@goatly/wasm`, and goatly's `query/`, `schema/`,
`engine/` and `wasm-data/`.)

## Why not every query in Rust

- **It was slower than the hybrid and little faster than JS.** Cold builds of the API site took
  6–12% longer than the hybrid's, with 25–46% more peak memory. Against the JS engine they were 5–9%
  faster with 10–19% less peak memory, and a post edit at 20,000 posts took 2.7 s instead of 3.6 s.
  On the Markdown site the two tied (10.8 s and 11.0 s), and with 3 GB to plan with they tied (24.2
  s and 24.4 s, 1–2 workers each). Warm builds took about 100 MB more (487 MB against 386 MB), and
  the query loop alone was slower than the JS engine's (7.4 s against 6.1 s for 50,001 pages, with
  540 MB against 409 MB of peak RSS).
- **Resolvers are JS.** Gatsby plugins add fields as JS functions that take graphql-js' arguments,
  context and info, so a Rust engine calls into JS for each of them, per field. In the cold build of
  the 21,252-page site the workers spent 12.6 s on queries, against 13.8 s in JS and 4.2 s in the
  hybrid.
- **JS' semantics, written again.** Results have to match what Gatsby sites expect, so the engine
  carried a port of V8's TimSort, JS' equality and coercion, the number formatting of
  `JSON.stringify`, graphql-js' completion and error rules, and a decoder of msgpackr's records.
  Each has to follow its original from then on.
- **A runtime of its own.** A per-thread allocator, a table of thread slots that adopts the memory
  of workers that exited, and a node store shared by the query workers (a worker that reads a type
  another one is loading waits with `Atomics.wait`). It builds with the `atomics` target feature,
  which rustc reports as not stably supported, and one shared memory holds at most 4 GiB and eight
  workers.
- **Nothing to fall back on.** The JS engine is gone in that design: without the module, or after a
  trap, no query runs.

## Why not keep the hybrid

- **Few sites reach the Rust side.** A page query runs there only when all of it lowers to a plan:
  an explicit schema, `@link` by id, filters and sorts on own scalar fields, no custom resolvers.
  Anything else sends the whole query to JS. Cold builds of the sites in this repository with
  `--verbose`:

  | Site               | Page queries in WASM          | Reasons logged                                                                                      |
  | ------------------ | ----------------------------- | --------------------------------------------------------------------------------------------------- |
  | Markdown benchmark | none                          | `MarkdownRemark.html: a custom resolver`, `a sort by a nested field`, `frontmatter is not a scalar` |
  | Example blog       | none                          | `MarkdownRemark.html: a custom resolver`, `a sort by a nested field`                                |
  | Example gallery    | none                          | `File.childImageSharp: a custom resolver`                                                           |
  | API benchmark      | 5,500 of 5,502 (#169's count) |                                                                                                     |

- **One field leaves it.** One `createResolvers` field added to the query of the API site's post
  template (5,502 pages, cold builds, two runs each):

  |                          |      Time | Peak memory | Workers' query time |
  | ------------------------ | --------: | ----------: | ------------------: |
  | As is                    | 6.6–7.3 s |  699–701 MB |           1.2–1.3 s |
  | One resolver field added | 7.6–8.1 s |  926–944 MB |           2.6–2.7 s |

  That is the JS engine's time (7.5 s) and most of the way to its memory (1,056 MB). Nothing in the
  build says why it got slower.

- **Two engines.** Every query feature existed twice or made the Rust side give the query up, a
  parity suite and a verify mode kept the two in agreement, and the worker pool planned for both: a
  worker's need depended on whether every query of a run lowered (256 MB against 512 MB).

## What it costs

Against the hybrid, cold builds of an API site whose page queries all lowered are 12–24% slower with
54–62% more peak memory, and with 3 GB to plan with the pool runs 1–2 workers instead of 3 (24.4 s
instead of 18.4 s). A site whose page queries already ran in JS builds as it did.

## Measurements

**Setup.** One 4-core / 15 GB Linux VM on 3 December 2026, Node 22.23, the logfile store, `.cache`
and `public` on a tmpfs. The three builds ran interleaved, in an order rotated per round. Cells are
wall time / peak PSS of the process tree, medians of the rounds. The VM is noisy: compare within a
table.

### API site

The [large profile](benchmarks.md#bigger-pages-the-large-profile) with 5,000 posts (5,502 pages), 3
rounds:

|                                 |         Hybrid |       All Rust |           All JS |
| ------------------------------- | -------------: | -------------: | ---------------: |
| Cold build                      | 6.7 s / 686 MB | 7.1 s / 857 MB | 7.5 s / 1,056 MB |
| Warm build, nothing changed     | 1.3 s / 310 MB | 1.1 s / 325 MB |   1.2 s / 302 MB |
| One post edited (507 queries)   | 1.5 s / 348 MB | 1.4 s / 349 MB |   1.7 s / 327 MB |
| One author edited (406 queries) | 1.9 s / 456 MB | 1.8 s / 470 MB |   2.0 s / 466 MB |
| Post template edited            | 3.2 s / 473 MB | 3.1 s / 492 MB |   3.2 s / 472 MB |

The same site with 20,000 posts (21,252 pages), 2 rounds:

|                                                      |                     Hybrid |                       All Rust |                         All JS |
| ---------------------------------------------------- | -------------------------: | -----------------------------: | -----------------------------: |
| Cold build                                           |            18.5 s / 902 MB |              20.8 s / 1,314 MB |              22.9 s / 1,461 MB |
| … with 3 GB to plan with (`GOATLY_TEST_MEMORY=3000`) | 18.4 s / 787 MB, 3 workers | 24.2 s / 1,071 MB, 1–2 workers | 24.4 s / 1,157 MB, 1–2 workers |
| Warm build, nothing changed                          |             2.4 s / 381 MB |                 1.9 s / 487 MB |                 2.3 s / 386 MB |
| One post edited (1,257 queries)                      |             3.2 s / 479 MB |                 2.7 s / 513 MB |                 3.6 s / 427 MB |
| One author edited (1,006 queries)                    |             3.8 s / 712 MB |                 3.4 s / 732 MB |                 4.6 s / 759 MB |
| Post template edited                                 |             8.1 s / 565 MB |                 8.1 s / 669 MB |                 8.1 s / 569 MB |

(The 3 GB row is one run. `GOATLY_TEST_MEMORY` sets what the pool plans with; it enforces no limit.)

### Markdown site

The [Markdown site](benchmarks.md#the-markdown-site) with `gatsby-transformer-remark`, 3,000 posts
(3,172 pages), 2 rounds:

|                               |          Hybrid |        All Rust |          All JS |
| ----------------------------- | --------------: | --------------: | --------------: |
| Cold build                    | 11.0 s / 759 MB | 10.8 s / 822 MB | 11.0 s / 757 MB |
| Warm build, nothing changed   |  1.8 s / 322 MB |  1.5 s / 342 MB |  1.5 s / 329 MB |
| One post edited (171 queries) |  2.4 s / 447 MB |  2.6 s / 443 MB |  2.5 s / 427 MB |
| Post template edited          |  2.3 s / 392 MB |  2.4 s / 419 MB |  2.3 s / 400 MB |

### Page queries alone

[Without bundling and rendering](benchmarks.md#page-queries) (`query-bench.mjs`, which ran the JS
engine in the hybrid too), medians of 3 runs, 3 rounds at 10,001 pages and 2 at 50,001:

|                                | Hybrid | All Rust | All JS |
| ------------------------------ | -----: | -------: | -----: |
| 10,001 pages                   | 1.58 s |   1.63 s | 1.46 s |
| 50,001 pages                   |  6.8 s |    7.4 s |  6.1 s |
| 50,001 pages: V8 heap retained | 157 MB |    34 MB | 157 MB |
| 50,001 pages: peak RSS         | 417 MB |   540 MB | 409 MB |

### Checks and limits

- All three builds passed their test suites (1,716, 1,690 and 1,689 tests).
- The Markdown benchmark site (1,000 posts, 2,153 files) and the example blog were byte-identical
  across the three builds, built from the same path, and the digests of `query-bench.mjs` (all
  results and recorded dependencies) matched at 10,001 and 50,001 pages.
- Not measured: Bun, macOS, Windows, the SQLite store, sites above 21,252 pages.
- Reproduce, in `examples/benchmark-api`: `node bench.mjs --posts 5000 --profile large --sites
  api-delta` (and `--posts 20000`), `node bench.mjs --posts 3000 --sites markdown` and `node
  query-bench.mjs --pages 50000`.

## Where the JS engine has headroom

What the measurements point at, on the 21,252-page API site unless noted:

- **Garbage collection in the query workers**: 3.2 s of their 13.8 s of query time in the cold
  build.
- **Each worker's own copy of the node data**: about 157 MB of retained heap per worker at 50,001
  pages, most of the 1,461 MB peak against the hybrid's 902 MB.
- **Incremental queries on the main thread**: 0.93 s for the 1,257 queries of a post edit, against
  0.53 s in the Rust engine.
- **What a worker is planned to need** (not measured): 512 MB until the workers report, and their
  reports only raise it. With 3 GB to plan with, that left room for 1–2 workers.

An optimization can be checked against `query-bench.mjs`: the same digest, the same results.
