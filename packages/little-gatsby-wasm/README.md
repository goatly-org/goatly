# little-gatsby-wasm (spike)

This spike asks how much of little-gatsby's own internals could move to Rust compiled to
WebAssembly, and what that would buy for API-sourced builds of 100k, 200k and 400k pages.

These parts stay in JS:

- the Gatsby lifecycle and the public API surface;
- the reporter and logger;
- Vite, Rolldown and React SSR;
- graphql-js;
- msgpackr full-node decode;
- all file I/O.

**Status: the crates are not wired into builds.** `packages/little-gatsby/src` is unchanged. Each
crate is implemented, parity-tested against the TS code it would replace, and benchmarked at full
scale. The build-level numbers below are **modelled**: they combine those microbenchmarks with the
CPU profiles, heap snapshots and PSS timelines of real baseline builds. They are not measured from
an integrated build (see "Next step").

All builds and benchmarks used `examples/benchmark-api` only. The Markdown site was never built or
benchmarked.

## Layout

| path                             | what                                                                                                                                                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `../../crates/lg-abi`            | the raw `extern "C"` ABI shared by all crates: i32/i64/f64 arguments only, no wasm-bindgen, 1 MiB scratch in/out regions, `lg_alloc`/`lg_free`, and a counting allocator (`lg_bytes_in_use`, `lg_bytes_committed`) |
| `../../crates/lg-runtime`        | loader, the cost of a call across the JS/WASM boundary, and the shared-memory go/no-go gate (a private build plus a `wasm32-wasip1-threads` shared build)                                                          |
| `../../crates/lg-node-index`     | the compact node index of the logfile datastore and its bookkeeping, plus a zero-parse index image                                                                                                                 |
| `../../crates/lg-columns`        | slim rows, typed columns and sort/filter/in/distinct kernels for the lazy path of the query engine. Unsupported plans fall back to JS                                                                              |
| `../../crates/lg-incremental`    | compact page rows, node digests, classify, worker record merge, a binary state image and an output manifest                                                                                                        |
| `../../crates/lg-hash`           | bit-identical `createNodeId`/uuidv5, partition hash and murmur2, plus internal XXH3                                                                                                                                |
| `src/abi.mjs`, `src/runtime.mjs` | the JS side: `Core` (views, string packing) and `loadCore`/`attachCore` for private and shared memory                                                                                                              |
| `bench/*-parity.mjs`             | parity against the TS implementations, using real `createNodeId` ids and benchmark-api queries                                                                                                                     |
| `bench/<crate>.mjs`              | microbenchmarks at 100k/200k/400k pages, TS vs WASM time and memory                                                                                                                                                |
| `bench/baseline/`                | baseline API builds (`api-*.json`, logs) and the CPU profiles of cold and warm builds at 100k and 400k (`profiles/*.txt` aggregated, `profiles/raw-cpuprofiles.tgz` raw)                                           |
| `bench/results/`                 | microbench and parity results, `HEAP.md` (heap attribution and PSS timelines), `profile-windows.json`, and `estimate.json`                                                                                         |
| `bench/estimate.mjs`             | the build-level model. It runs no build: it only reads `bench/baseline` and `bench/results`                                                                                                                        |
| `spike-plan.json`                | the design that was chosen (memory-first), with the scoring of the alternatives                                                                                                                                    |

Each crate's README says what it replaces, what it leaves in JS and what it doesn't implement.

## Running it

Requires a Rust toolchain with the `wasm32-unknown-unknown` target installed; the shared build
also needs `wasm32-wasip1-threads`.

```bash
pnpm --filter little-gatsby-wasm build
```

```bash
node scripts/build-shared.mjs
```

```bash
pnpm --filter little-gatsby-wasm test
```

```bash
node bench/columns-parity.mjs --n 20000
```

The parity scripts are `runtime-`, `node-index-`, `columns-`, `incremental-` and `hash-parity.mjs`.
The benchmarks take `--n 100000,200000,400000 --runs 3`.

To reproduce the estimate from the committed inputs:

```bash
node bench/estimate.mjs --json bench/results/estimate.json
```

To re-derive `profile-windows.json`, extract `bench/baseline/profiles/raw-cpuprofiles.tgz` and run:

```bash
node bench/profile-windows.mjs --dir <extracted>/cpuprofiles
```

Both reproduce the committed JSON byte for byte, apart from the timestamp.

### Parity (last run)

| crate          | result                                                                                                                                                                                                 |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| lg-runtime     | 9/9 on Node 22.23 and on Bun 1.4.4 (400k ids, 3 workers on one shared memory, grow while reading, sealed generations)                                                                                  |
| lg-node-index  | 29/29 against `LogFileDataStore`                                                                                                                                                                       |
| lg-columns     | 0 differing results. Randomized: 5,755 equal and 6,245 fall back to JS (bucket counts from 10,000 query cases plus the extra distinct/aggregate checks). Benchmark-api queries: 22 equal, 20 fall back |
| lg-incremental | 37/37 at 400k                                                                                                                                                                                          |
| lg-hash        | 3,738,196 checks, 0 failures                                                                                                                                                                           |

Native `cargo test --release --workspace`: 53 passed, 0 failed, 1 ignored.

## Estimate: API builds

The baseline machine has 4 cores, 15 GB of RAM, Node 22.23 and 3 workers, running the API small
profile with full sync. Times are wall seconds. Memory is the peak PSS of the whole build process.
Ranges run from the best case to the worst case.

- **A** is Rust only: the five crates replace their TS counterparts and everything else is unchanged.
- **B** is A plus fixes that are pure JS:
  - an output manifest instead of per-page `existsSync`;
  - skipping the Vite build when nothing changed;
  - skipping the state rewrite on a nothing-changed build;
  - an `onCreatePage` fast path;
  - a mkdir prepass.

  These are never credited to Rust.

### Time (wall seconds)

| pages | build           | baseline |           A: Rust only |        B: A + JS fixes |
| ----- | --------------- | -------: | ---------------------: | ---------------------: |
| 100k  | cold            |     34.5 | 31.4–32.4 (1.07–1.10×) | 29.3–32.2 (1.07–1.18×) |
| 100k  | warm            |      8.9 |   6.8–8.0 (1.12–1.31×) |   4.9–6.1 (1.47–1.81×) |
| 100k  | one post edited |     11.9 |   7.8–9.5 (1.25–1.52×) |   7.0–9.1 (1.31–1.69×) |
| 200k  | cold            |     79.7 | 72.2–75.0 (1.06–1.10×) | 67.4–74.7 (1.07–1.18×) |
| 200k  | warm            |     18.5 | 13.6–16.4 (1.13–1.37×) |  9.7–12.9 (1.43–1.91×) |
| 200k  | one post edited |     23.7 | 15.4–19.2 (1.24–1.54×) | 13.7–18.3 (1.30–1.73×) |
| 400k  | cold            |    166.8 |   150–156 (1.07–1.12×) |   140–156 (1.07–1.19×) |
| 400k  | warm            |     45.8 | 35.0–41.2 (1.11–1.31×) | 20.6–28.8 (1.59–2.22×) |
| 400k  | one post edited |     52.1 | 34.2–42.4 (1.23–1.52×) | 29.0–39.1 (1.33–1.80×) |

### Peak memory (PSS, MB)

| pages | build           | baseline |         A: private memory | A: shared memory (hypothetical) |           B |
| ----- | --------------- | -------: | ------------------------: | ------------------------------: | ----------: |
| 100k  | cold            |    1,489 |     847–919 (−38 to −43%) |                         767–838 |     835–911 |
| 100k  | warm            |      826 |    658–865 (no firm gain) |                         658–865 |     534–757 |
| 100k  | one post edited |    1,499 |                 784–1,242 |                       718–1,161 |   660–1,133 |
| 200k  | cold            |    2,182 |   944–1,330 (−39 to −57%) |                       923–1,229 |   921–1,313 |
| 200k  | warm            |    1,358 |                 848–1,482 |                       848–1,482 |   769–1,234 |
| 200k  | one post edited |    1,693 |               1,218–1,792 |                     1,090–1,614 |   967–1,545 |
| 400k  | cold            |    3,039 | 1,943–2,351 (−23 to −36%) |                     1,662–2,351 | 1,897–2,317 |
| 400k  | warm            |    2,687 |  1,779–2,484 (−8 to −34%) |                     1,779–2,484 | 1,729–2,089 |
| 400k  | one post edited |    2,921 |  2,567–3,090 (−12 to +6%) |                     2,256–2,739 | 1,942–2,589 |

The 200k figures that depend on profiles, snapshots or timelines are interpolated between 100k and
400k. The 200k microbenchmarks and baselines are measured.

### Where the gains come from

All figures are at 400k; the full per-component tables are printed by `bench/estimate.mjs`.

- **The cold worker list and tag views (`lg-columns`)** are the largest Rust win.
  - Today each worker builds the whole Post set as slim sets, lazy views and sort orders for the
    list and tag pages.
  - That costs 6.5–12.2 s per worker at 400k, about half of it GC on a 300–790 MB heap.
  - Replacing these views saves 7.4–9.1 s of cold wall time and is most of the cold memory gain:
    the page-phase tail drops from 3,367 to 2,153–2,293 MB on the timeline.
- **`distinct(tags)` in createPages (`lg-columns`)** saves 1.2–2.4 s plus 0.6–1.8 s of GC. Today it
  reads and decodes every Post.
- **The incremental state (`lg-incremental`):**
  - A binary image replaces the 568–616 MiB JSON string written on save.
  - Save saves 1.2–1.4 s, load 0.8–1.0 s, classify and skip CPU 0.5–1.2 s.
  - It also removes about 410 MB of live heap from the warm main thread.
- **The node index (`lg-node-index`):**
  - Index load saves 0.6–0.7 s, the worker index load 0.6 s, ingest 0.4–1.0 s and persist 0.4 s.
  - In memory, main drops from 182 to 70 MB after ingest and each worker from 61 to 41 MB, but main
    keeps about 70 MB of images.
- **Costs:**
  - Slim rows add 0.9–1.3 s to cold sourcing.
  - Mapping positions back to id strings costs 0.04–0.28 s and about 22 MB per thread.
- **JS fixes (column B):**
  - On a warm 400k build they save 12.4–14.4 s on top of A: the manifest 7.1–11.1 s, the Vite skip
    3.7–9.2 s and the state-write skip 2.0–3.3 s. These overlap, so they don't add up.
  - That is 57–73% of the total warm gain, and none of it needs Rust.

### Why cold barely moves

React SSR and file I/O are about 80% of cold worker time, and they stay in JS.

- At 400k the page phase is 129.6 s, and a render-only build (the template edit) still takes 100.4 s.
- Making every query and every first-time mkdir free would shrink a cold build by at most 1.21×.
- Even a free Rust GraphQL executor would add only about 1.05× on top of A.

Cold therefore stays at 1.06–1.12×. The measurable cold win is memory, not time.

## What should stay in JS

- **Lookups of one id at a time.**
  - A single crossing costs 267–393 ns, against 108 ns for `Map.get` at 400k.
  - `locate` runs at 0.28–0.38× of TS.
  - Only batched work, such as whole-type views, distinct, classify and the images, should cross
    the boundary.
- **Public hashes.**
  - Partition hash runs at 0.53× and murmur2 at 0.66× of TS; SHA-1 is about 3× slower.
  - `createNodeId` gains only 0.04–0.06 s at 400k.
- **The output check in Rust.** A stat manifest in Rust is slower than `existsSync` (0.63–0.75×).
  The win is a directory-listing manifest, written in TS.
- **The worker record merge.** It runs on an idle main thread, so it gains nothing on wall time.
- **Render, fs I/O, msgpackr decode, `onCreatePage`, Vite and `allPost{id slug}`.** graphql-js
  resolves full nodes, so only the distinct half of the createPages query moves.

**Shared memory is a no-go for now.**

- An empty call costs 7.5 ns with shared memory against 2.7 ns with private memory, and a single-id
  crossing doesn't meet the ≤ 250 ns gate.
- `lg_abi`'s static scratch regions aren't safe to share.
- `lg-node-index` and `lg-columns` have no shared build.

Without shared memory, each worker holds a private copy of the index and the columns. That is why
the one-post-edited build at 400k may gain no memory at all.

## Recommendation

1. **Do the JS-only fixes first:** the manifest, the Vite skip, the state-write skip, the
   `onCreatePage` fast path and the mkdir prepass.
   - They deliver most of the warm and edit gains with no new toolchain.
   - One caveat: the manifest stops noticing a file deleted inside an existing page directory.
2. **If peak memory at 200k–400k matters, `lg-columns` is the crate worth integrating.** It gives
   23–57% lower cold peaks and 7–9 s off cold 400k. `lg-incremental` (binary state) is the second.
3. **`lg-node-index` is modest; leave out `lg-hash` and shared memory.** `lg-node-index` saves about
   1–2 s and some memory. `lg-hash` and shared memory gave no gain.

## Next step

Validate with an integrated build before committing to Rust. Put `lg-columns` and `lg-incremental`
behind a flag (`LITTLE_GATSBY_WASM=1`), then run cold and warm API builds at 100k and 400k.

The model's largest assumptions:

- **Worker view bursts.** The 7.4–9.1 s comes from one profiled run per scale, with uneven bursts
  per worker.
- **GC.** The GC reduction factors are modelled.
- **`distinct`.** The model assumes `distinct` can be answered without reading nodes.
- **Edit builds.** There is no PSS timeline or profile for them.

Single baseline runs vary by ±10–20%.

The binary images change the `.cache` format. Existing caches are invalidated once.
