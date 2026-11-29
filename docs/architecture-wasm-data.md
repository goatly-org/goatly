# Architecture: page queries in WebAssembly

The page queries of a build run in `lg-data.wasm`, a Rust crate compiled to WebAssembly (package
[`little-gatsby-wasm`](../packages/little-gatsby-wasm)), in the query workers and in the main
thread. The JS query engine (graphql-js and the compiled plans of `query/execute.ts`) stays as the
fallback for everything WASM does not run. This page records the decisions behind that design, in
the form of architecture decision records: the context, what was decided, and the alternatives
that were considered.

## Contents

- [Context](#context)
- [Overview](#overview)
- [Decisions](#decisions)
  1. [One crossing per batch of pages](#1-one-crossing-per-batch-of-pages)
  2. [Plans lowered in JS from the GraphQL documents](#2-plans-lowered-in-js-from-the-graphql-documents)
  3. [The store is ingested from the logfile data file in Rust](#3-the-store-is-ingested-from-the-logfile-data-file-in-rust)
  4. [One shared, sealed memory for all threads](#4-one-shared-sealed-memory-for-all-threads)
  5. [WASM by default, JS as the fallback per query and per page](#5-wasm-by-default-js-as-the-fallback-per-query-and-per-page)
  6. [Exact parity with the JS path](#6-exact-parity-with-the-js-path)
  7. [The main thread reads the live store, nothing is persisted for it](#7-the-main-thread-reads-the-live-store-nothing-is-persisted-for-it)
  8. [An off switch and a verify mode, as debugging aids](#8-an-off-switch-and-a-verify-mode-as-debugging-aids)
  9. [A package of its own](#9-a-package-of-its-own)
  10. [The crate lives in the package](#10-the-crate-lives-in-the-package)
  11. [Built in CI and at publish, not committed](#11-built-in-ci-and-at-publish-not-committed)
  12. [Worker lifecycle: call gates and freed thread buffers](#12-worker-lifecycle-call-gates-and-freed-thread-buffers)
  13. [Bun](#13-bun)
  14. [The partitioned layout: segments mapped in JS](#14-the-partitioned-layout-segments-mapped-in-js)
- [Measured effect](#measured-effect)
- [Known limits](#known-limits)
- [Where the code is](#where-the-code-is)

## Context

Large sites (100k–400k pages, e.g. a headless CMS with posts, authors and categories) spend most of
a cold build in page queries. Each query worker rebuilds the data layer in its own V8 heap: the
datastore's index, the query engine's views and indexes of the filter and sort values, slim nodes,
decoded nodes, and the results it holds for rendering. With 4 workers that is 4 copies of the
same structures, and V8 objects cost tens of bytes per value. At 400k posts a cold build peaked at
2.7–3.1 GB of memory, and the adaptive worker pool had to run fewer workers on smaller machines.

The query shapes of such sites are few and regular: a page by id with `@link`ed nodes and
`@dateformat` dates, list pages sorted by a date, and tag, author and category pages that filter
all posts. The idea: keep one compact, read-only copy of the fields those queries read, outside the
V8 heaps, shared by every thread, and answer a page there – result JSON and dependencies – without
building JS objects for the nodes at all.

## Overview

```
main thread                                           query workers (and the main thread itself)
───────────                                           ─────────────────────────────────────────
GraphQL documents ── lower.ts ──► plan IR (JSON)
logfile store ── image (types, record addresses, structures, files: [{ base, length, path }])
          │                                           attachData(): same memory, own stack + TLS
          ▼                                                     │
createDataHost(): one shared WebAssembly.Memory                 ▼
  lgd_init → ingest (pread + msgpackr decode in Rust)    runBatch([{ planId, vars } × 64])
  → register plans → finish (indexes) → seal  ─────────►   ──► per page: data JSON, n, c
                                                         (fallback pages run in JS)
```

- `packages/little-gatsby/src/node/wasm-data/lower.ts` lowers each page query to the plan IR, or
  says why it can't (the query then runs in JS).
- The logfile datastore describes its nodes as records in its files – the data file, or the
  segment files of the partitioned cache layout (`persistedImage()` for the query workers,
  `liveImage()` for the main thread).
- `createDataHost` (little-gatsby-wasm) instantiates the module on a new shared memory; the store is
  built from the data file in Rust, with only the fields the plans read, and sealed.
- Every thread that runs page queries hands a batch of pages (plan id and variables as JSON) to
  `runBatch` and gets each page's `data` JSON and its dependency lists back, or a fallback.

## Decisions

### 1. One crossing per batch of pages

**Decision.** A call into WASM runs a batch of 64 pages: the input is the plan id and the variables
of each page, the output each page's finished `data` JSON (the bytes `JSON.stringify` writes) and
its node and connection dependencies, already sorted and collapsed. JS does not touch nodes of a
WASM page.

**Alternatives.**

- _WASM as the node store behind the JS query engine_ (`getNode`, field reads, filter and sort
  values per call). Measured, a call from JS into WASM with a string result costs about 270–390 ns,
  against about 108 ns for a `Map.get` of a decoded node. A page reads hundreds of values, so the
  crossings alone would make queries slower than today's JS, and every value would still become a
  JS object. Rejected.
- _A call per page._ Workable, but batching costs nothing and amortizes the encoding of the
  variables and the decoding of the results into one buffer each.

**Consequences.** The executor (filters, sorts, links, `@dateformat`, JSON, dependencies) has to be
complete in Rust for every query it accepts; nothing can be left to JS halfway through a page.

### 2. Plans lowered in JS from the GraphQL documents

**Decision.** little-gatsby lowers a validated GraphQL document to a small plan IR in JS
(`lower.ts`): it collects fields as the executor does (`collectFields` of `query/execute.ts`, so
the response key order and fragment merging are the executor's), and classifies each field by its
resolver. Its own resolvers are tagged (`schema/resolver-kinds.ts`: `findOne`, `findMany`, `@link`,
`@dateformat`); a field resolved by anything else (a plugin's resolver, `createResolvers`) makes the
whole query unsupported. Rust gets JSON: selections, ops (`leaf`, `date`, `object`, `link`,
`findOne`, `findMany`), filters, sorts, variables.

**Alternatives.**

- _A GraphQL engine in Rust_ (parsing, validation, schema). It would have to reproduce graphql-js'
  validation and coercion, little-gatsby's schema building (inference, `@dontInfer`, extensions,
  `createTypes`, interfaces) and plugin resolvers it can't run anyway. The schema lives in JS and
  plugins change it; a second implementation would drift. Rejected.
- _Executing the JS plans of `query/execute.ts` with a WASM node store_: see decision 1.

**Consequences.** The IR covers only what lowering accepts; adding a feature means a lowering rule
and an executor rule. Lowering is per query text, once per build (cheap).

### 3. The store is ingested from the logfile data file in Rust

**Decision.** The store is built from the logfile datastore's own data file: JS passes each type's
record addresses (in the type's insertion order) and msgpackr's shared record structures; Rust reads
the file with positional reads (an `lg_pread` import, one file descriptor per file for all threads;
the partitioned layout's segment files: decision 14), decodes
the msgpackr records itself (`NODE_CODEC`, structured clone extension) and keeps the projected
fields in its own compact encoding. Long strings (e.g. `body`) stay on disk as cold fields and are
read again for the pages that select them.

**Alternatives.**

- _Serializing JS node objects into WASM._ The main thread would have to decode every node into V8
  first (the memory this is meant to save) and encode it again. Rejected.
- _A store format of its own, persisted with the build._ More files and another invalidation
  problem, while ingesting the data file is cheap. Left for later (see [Known limits](#known-limits)).

**Consequences.** The decoder must reproduce what msgpackr decodes (covered by the `values.json`
fixtures of the crate's tests); values WASM can't render exactly (Maps, Sets, BigInts, cycles,
invalid Dates) make the plans that read them rejected or the page a fallback. Only the logfile
datastore has an image; with another datastore (SQLite, in-memory) page queries run in JS.

### 4. One shared, sealed memory for all threads

**Decision.** The main thread creates one shared `WebAssembly.Memory` (`wasm32-wasip1-threads`,
up to 4 GiB), builds the store there and seals it: after `lgd_seal` nothing writes to it. Each
query worker instantiates the same module on that memory with a stack and a TLS block of its own
(allocated by the main thread) and only reads the store. A thread's private memory is its input
buffer and output arena.

**Alternatives.**

- _A store per worker_ (each worker ingests the data file into its own memory). Simpler – no
  shared memory, no threads in WASM – but it multiplies the store by the number of workers, which
  is the cost this design removes from the V8 heaps.
- _A shared store that is updated during the build_: needs locking on every read. The build's
  nodes don't change while page queries run, so sealing is enough.

**Consequences.** Threads on shared memory need the `atomics` target feature (unstable in rustc,
one warning in the build) and care at thread exit (decision 12). The store is built once per run of
query workers, while the workers start. A worker whose queries all run in WASM holds no data layer:
the memory governor (`build/memory-governor.ts`) starts with 256 MB per worker instead of the JS
path's 512 MB and then, once the bundles are built (a worker has loaded its renderer), follows the
workers' reports (1.25 × the recent peak of the heap and WASM memory a worker reports, plus 32 MB
beside them; on Bun 1.7 × plus 64 MB, never below 256 MB) – measured 35–80 MB of heap per worker for
20k–100k posts, about 90 MB of RSS per added worker at 100k. With 2.8 GB of memory (100k posts) a
build ran 3 workers instead of 1–2, in 34 s instead of 56 s.

### 5. WASM by default, JS as the fallback per query and per page

**Decision.** WASM is the default path for every page query of a build: in query workers and in
the main thread (small builds, incremental builds below the parallel-query threshold, parallel
queries off, pages the workers left, pages queried during rendering), with no minimum number of
pages. When no page to run has a supported query (e.g. a warm build), no store is built. JS runs:

- per query: queries the lowering rejects (custom or `createResolvers` resolvers, `SitePage`,
  interfaces and unions, `JSON` and custom scalars, filters with more than one predicate, filters
  and sorts on nested or resolved fields, `@dateformat` with options or other locales, `@skip` /
  `@include` with variables, …) and plans Rust rejects when it sees the data (a sort field with
  mixed types, an unrenderable value in a projected field, …);
- per page: variables that aren't plain JSON values, and the fallbacks of a batch (a value
  `@dateformat` formats with dayjs, a null in a non-null position, a link value that is not an id,
  …);
- per build: the datastore has no image (SQLite, a custom store),
  the runtime has no shared WebAssembly memory, the module is missing (one warning), or the store
  could not be built (a warning);
- static queries and `createPages`' `graphql`, which are not page queries.

**Alternatives.** _Opt-in for large builds_ (as first prototyped: an environment variable and at
least 2,000 dirty pages, query workers only). Two paths in production that are used differently
by size let bugs hide in the less used one; making WASM the default for every page query means
every build and every test exercises it.

**Consequences.** Every e2e test of the repository builds with WASM. The cost for small and
incremental builds is building the store (see decision 7).

### 6. Exact parity with the JS path

**Decision.** A page answered in WASM must give byte-identical result JSON and the same `n`/`c`
dependency lists (node ids and connection types, sorted and collapsed as `serializeDependencies`
writes them) as the JS path. Anything WASM can't reproduce exactly is a fallback, not an
approximation.

**Why.** Incremental builds compare a page's result hash with the last build's to decide whether
to render it again, and use its recorded dependencies to decide which queries to run next time. A
different byte (key order, number formatting, string escaping) re-renders pages for nothing; a
missing dependency leaves a page stale after its data changed. Builds mix the two paths – a page
can be queried in WASM in one build and in JS in the next – so both must agree.

**How it is checked.** The crate's tests run against fixtures written by little-gatsby
(`test/wasm-data-parity.test.ts` writes them: msgpackr values, and a site with every page's
expected result from `runGraphQL`); the parity test runs the same pages through the module in the
main thread and in two worker threads; the e2e test builds a site with edge cases with WASM, with
`LITTLE_GATSBY_WASM_DATA=0` and in strict verify mode, in query workers and in the main thread, and
compares the output and the recorded query state.

### 7. The main thread reads the live store, nothing is persisted for it

**Decision.** Query workers load the nodes as they were persisted, so their store is built from
`persistedImage()` right after the build persists the nodes for them (it refuses when nodes changed
since). The main thread runs its queries against the nodes as they are now: `liveImage()` writes the
datastore's buffered writes to the data file (as any read would) and describes the records where
they are. Records in the logfile store are append-only and only `persist()` compacts the file,
which a build does after its page queries; the host keeps its own file descriptor, so even a
compaction later in the build doesn't affect it. (Partitioned: the image holds the current
segment's length after the flush; later appends to it are not part of the image.)

**Alternatives.** _Persisting before the main thread's queries_, as for the workers. Correct too,
but it moves the end-of-build persist earlier, makes a second one necessary when nodes change
later (SitePage nodes created by queries, `onPostBuild`), and writes an index the main thread
doesn't need. The live image costs nothing beyond the flush.

**Cost.** Building the store in the main thread, measured with `--verbose` (`wasm-data: store of
… nodes built in …`) on the benchmark API's large profile:

- 1,000 posts (1,237 nodes, 1,302 pages), a cold build with every page query in the main thread:
  the store took 50–70 ms; the page queries 0.39–0.45 s with WASM, 0.41–0.51 s in JS.
- 20,000 posts (20,237 nodes), one post edited (1,257 dirty pages, below the parallel-query
  threshold): the store took 0.30–0.32 s; the page queries, store included, 0.42–0.47 s with WASM
  against 0.62–0.75 s in JS; the whole build 7.0–7.5 s either way.

An incremental build pays the store once; a build with nothing to query builds none.

### 8. An off switch and a verify mode, as debugging aids

**Decision.** `LITTLE_GATSBY_WASM_DATA=0` (or `false`, `off`) runs every page query in JS.
`LITTLE_GATSBY_WASM_DATA=verify` runs every page WASM answers in both, uses the JS result, counts
the differences in the build's `wasm-data:` line and writes the first 50 to
`.cache/wasm-data-mismatch.jsonl`; with `LITTLE_GATSBY_WASM_DATA_STRICT=1` a difference fails the
build. `LITTLE_GATSBY_WASM_DATA_FILE` loads another `lg-data.wasm`. Any other value (or none) is
the default. With `--verbose` the build logs why each query runs in JS, the store's size and build
time, and per run the pages answered in WASM and the fallbacks by reason.

**Why.** If a build behaves differently than before, `=0` tells whether WASM is the cause, and
`=verify` shows which pages differ. They are not configuration: the default is meant to be right.

### 9. A package of its own

**Decision.** `packages/little-gatsby-wasm` holds what knows the ABI: the crate, its build script,
the compiled `dist/lg-data.wasm`, and the loader (`src/runtime.ts`: instantiating on the shared
memory, the host's ingest/seal API, a stack and TLS block per worker, attaching a worker, encoding
and decoding batches, freeing a gone worker's buffers) with the plan IR's types. It is shipped as
built JavaScript with hand-written types (`types/index.d.ts`, checked against the source by
`test/types.ts`), like the other packages, and does not depend on little-gatsby. little-gatsby
depends on it (`workspace:*`) and keeps what depends on its internals: the lowering (GraphQL
schema and documents), the datastore images, the integration in the main thread and the worker
runner, and the build wiring (`src/node/wasm-data/`, `build/index.ts`, `build/query-worker(s).ts`).

**Alternatives.** _Everything in little-gatsby_ (as prototyped: a TypeScript port of the loader
in little-gatsby next to a JS copy in the spike package). Two implementations of the same ABI, and
the Rust build inside the core package. Rejected; there is one runtime implementation now.

**Consequences.** little-gatsby imports the package lazily (`import("little-gatsby-wasm")`): when
the package or its module can't be loaded, builds warn once and run in JS.

### 10. The crate lives in the package

**Decision.** The crate is `packages/little-gatsby-wasm/crate` (its own `Cargo.toml` and
`Cargo.lock`, no cargo workspace at the root).

**Why.** The package is the unit that builds, tests and ships it: its `build` script compiles the
crate next to it, CI caches `crate/target`, and the crate's README, fixtures and the loader that
implements its ABI are in one directory. A root `crates/` workspace with a single crate would add a
second top-level tree whose only consumer is this package. If more crates come, a workspace can be
created inside the package.

### 11. Built in CI and at publish, not committed

**Decision.** `dist/lg-data.wasm` is gitignored. The package's `build` script (part of the root
`pnpm build`) compiles it with `cargo build --release --target wasm32-wasip1-threads` and the
target features and link flags of a module on an imported shared memory. CI installs Rust and the
target (`dtolnay/rust-toolchain`, cached with `Swatinem/rust-cache`) in every job that runs
`pnpm build`, and a `rust` job runs `cargo fmt --check` and `cargo test`. `files` includes `dist`,
so the published package works without Rust; `prepack` fails without the module.

**Locally**, without Rust, `pnpm build` warns and skips the module, and builds run every page query
in JS with one warning. In CI (`CI=true`, or `LITTLE_GATSBY_WASM_REQUIRED=1`) a missing toolchain
fails the build, and the WASM e2e test fails instead of being skipped when the module is missing,
so CI always proves the WASM path.

**Alternatives.** _Committing the binary_: a 0.5 MB blob in every change of the crate, and nothing
guarantees it matches the source. Rejected.

### 12. Worker lifecycle: call gates and freed thread buffers

**Decision.**

- A worker terminated while it is inside a call could hold the allocator's lock in the shared
  memory and hang every other thread. Each worker has a call gate (an `Int32` in shared memory):
  it sets a bit around each call of a WASM export (not around the JS that encodes a batch's
  variables or decodes its results, where a worker can run out of V8 heap), and the main thread
  sets a "stopped" bit before it terminates a worker. A worker refuses to start a call once that
  bit is set; a worker that is in a call is terminated when the call returns (the main thread
  polls without blocking, and does not terminate it on a timer). A worker that has exited is not
  waited for. Exports that a worker calls outside the gate never allocate (`lgd_thread_bytes`). A
  worker that still dies in a call stops the WASM side for the rest of the run (the pages run in
  JS); workers still in a call are then terminated at once, since nothing uses that memory any
  more.
- A worker's input buffer and output arena live in the shared memory and are reached through its
  TLS block. After each batch, buffers that grew past 8 MiB are trimmed to it. A worker frees them
  when it finishes (`detach()`); when it exits or is terminated without that, the main thread frees
  them (`lgd_thread_slot` gives the slot's offset in a TLS block, `lgd_release_thread_at` frees the
  buffers of a gone thread), together with its stack and TLS block. A replacement worker gets new
  ones.

**Alternatives.** _Leaking them_ (bounded by the trim: 16 MiB per worker that ever ran) was the
first version; freeing them keeps the shared memory flat when the adaptive pool replaces workers.

### 13. Bun

Bun 1.4.4 has shared `WebAssembly.Memory`, worker threads that accept it and `Atomics`:
the benchmark API site builds with WASM page queries on Bun, in query workers and in the main
thread, with no difference in strict verify mode, and the Bun CI job runs the WASM e2e test
(`-t Bun`). If a runtime has no shared WebAssembly memory, the build logs it (verbose) and runs the
page queries in JS.

### 14. The partitioned layout: segments mapped in JS

**Context.** In the `"partitioned"` cache layout (`segmented: true`) the logfile datastore keeps
its records in immutable segment files instead of one data file. Addresses point into one virtual
address space: a segment holds `[base, base + length)` of it, its records are at `offset - base`
of its file, and a record never crosses a segment. A `persist()` may compact segments (copy their
live records into the current one and delete their files, `removeUnlisted()`) and, rarely, pack the
bases again (`rebase()`: every address changes, no file does).

**Decision.** The image lists the segments by base – `[{ base, length, path }]`, copies of the
store's values when the image is taken – next to the addresses, unchanged. `createDataHost` opens
one read-only descriptor per segment right away (synchronously after taking the image, so no
`persist()` comes between) and keeps them until `close()`; workers get the descriptor table in
their `workerData` (descriptors are valid in every thread of the process). `lg_pread` maps the
virtual offset to its segment in JS (a binary search, with a last-hit cache per instance), reads at
`pos - base` and clamps the read to the segment's end. The crate's `pread` stops after a short
read, so a read-ahead window never spans two files, even when the next segment starts right at
the end of this one. A single data file is the same table with one entry at base 0.

**Why the mapping is in JS, not a segment table in Rust.** The crate already gets every byte
through one import; mapping there keeps the ABI as it was (`lg_pread(ptr, len, pos)`, positions
are record addresses as before) and the Rust store unaware of files: ingest and cold reads work on
virtual offsets either way. A table in Rust would need a new export to load it, an import with a
file index, and a second place that knows the layout of the logfile store. The cost of the JS side
is one more comparison per read (the last-hit cache: ingest reads in file order, so nearly every
read hits the segment of the read before), against reads of up to 8 MiB.

**Consequences.**

- A segment file deleted while a host still reads it: the build's order avoids it (a run of query
  workers closes its host before the next `persist()` – the deferred SitePage pages' second run
  persists first and takes a new image; the main thread's host is closed before the end-of-build
  persist), but nothing depends on that: the descriptor keeps a deleted file readable on Linux and
  macOS (the tests delete the files right after creating the host). On Windows, libuv opens files
  with `FILE_SHARE_DELETE` and, since libuv 1.49 (Node 22.22 / 24.11, both supported minimums),
  unlinks with POSIX delete semantics where the file system has them (NTFS on Windows 10 1809+ and
  Windows 11): the name goes at once and the open handle keeps reading, as on Linux. On FAT/exFAT,
  and possibly ReFS and network shares, the delete falls back to delete-on-close: the handle keeps
  reading, but the name stays "delete pending" until the last reader closes it, and creating a file
  of that name fails with `EPERM` meanwhile. The cleanup tolerates that (a segment it cannot remove
  is left and removed by a later `persist()`; new segments get new names). CI runs the tests on
  Windows (NTFS) and macOS too.
- Positional reads (`fs.readSync` with a position) on one descriptor shared by the main thread and
  the workers are correct on every platform; on Windows they are serialized per handle (a
  synchronous handle has one file position, so the I/O manager runs its reads one at a time), so
  parallel workers reading the same segment may wait for each other there.
- `rebase()` changes the store's bases, not an image's: the image has the bases its addresses
  were computed with. A rebase only happens inside `persist()`, which also makes a new image
  necessary for the workers anyway.
- One descriptor per segment while a host is open: the datastore keeps at most a few hundred
  segments (64 MiB each, the small ones merged once there are more than 64), so this stays far
  below the usual descriptor limits. `close()` closes all of them, after the workers that read
  them, and a `createDataHost` that throws after opening them (a mismatched module, a refused
  memory reservation; the build then falls back to JS) closes them before it throws.

## Measured effect

The API benchmark site (`examples/benchmark-api`, large profile), cold builds on a 4-core VM,
before and after (the same queries, results and dependencies): with 400k posts the peak memory went
from 2.7–3.1 GB to 1.81–1.83 GB and the build from 184–189 s to 161–163 s; with 100k posts the peak
went from 1.37–1.40 GB to 0.81–0.83 GB; after editing one post at 400k from 2.48–2.58 GB to
2.05–2.06 GB. Warm builds (nothing to query) are unchanged: they build no store.

## Known limits

- Only little-gatsby's own resolvers: a query with a field resolved by a plugin or `createResolvers`
  runs in JS, as do `SitePage` queries and the features listed in decision 5. The Markdown
  benchmark site (`frontmatter` sorts and filters, remark's `html` resolver) runs in JS entirely.
- Only the logfile datastore has an image (both cache layouts).
- The store is rebuilt for every build (and for a second run of query workers), from the data file
  or the segments;
  it is not persisted or updated incrementally.
- Develop runs its page queries in JS (one page at a time, on request).
- A sealed store is never freed inside its memory; each build creates a new memory, which goes away
  as a whole.
- Thread buffers are freed when a worker finishes or exits; while a worker runs they are bounded by
  the 8 MiB trim per buffer.
- The memory is at most 4 GiB (wasm32).
- Windows: see decision 14 for deleted-but-open segments (like Linux on NTFS with Windows 10
  1809+/11; "delete pending" names on FAT/exFAT and possibly ReFS/network shares) and for positional
  reads, which are serialized per shared handle (correct, possibly slower with many workers).
  Renames and removals that Windows fails while another handle (a reader, antivirus, the search
  indexer) holds the file are retried for about 1.5 s (`utils/fs-retry.ts`). The memory governor
  sees only `os.freemem()` there: no pressure signal (PSI, macOS's pressure level), no commit
  charge, no job-object limit, so it reacts to memory running out but not to the system slowing
  down for it.
- A thread's stack in the shared memory has no guard page, so the decoder refuses node values
  nested deeper than 1000 levels: such a node makes the store build fail, and that build's page
  queries run in JS (with a warning).

## Where the code is

| Path                                                       | What                                                          |
| ---------------------------------------------------------- | ------------------------------------------------------------- |
| `packages/little-gatsby-wasm/crate/`                       | the Rust crate (`README.md`: the ABI, the plan IR, semantics) |
| `packages/little-gatsby-wasm/src/`                         | the loader and the plan IR's types                            |
| `packages/little-gatsby/src/node/wasm-data/lower.ts`       | GraphQL documents → plan IR                                   |
| `packages/little-gatsby/src/node/wasm-data/host.ts`        | modes, module loading, the main thread and the workers' store |
| `packages/little-gatsby/src/node/wasm-data/worker.ts`      | a query worker's runner                                       |
| `packages/little-gatsby/src/node/schema/resolver-kinds.ts` | little-gatsby's resolvers, tagged for the lowering            |
| `packages/little-gatsby/src/node/datastore/logfile/`       | `persistedImage()` and `liveImage()` (with the segment table) |
| `packages/little-gatsby/test/wasm-data*.test.ts`           | parity and e2e tests                                          |
