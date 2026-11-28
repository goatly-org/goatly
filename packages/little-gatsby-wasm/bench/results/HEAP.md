# Memory baseline: PSS timeline and heap attribution (API site, small profile)

These are real builds of `examples/benchmark-api`: full sync, 3 query workers, Node 22.23, on 4 cores with 15 GB. No Markdown builds were run. Each scale was measured cold (empty `.cache` and `public`) and warm (nothing changed). The 100k scale is 95,220 posts, which gives 95,227 nodes and 100,003 pages. The 400k scale is 380,932 posts, which gives 380,939 nodes and 400,001 pages.

How the numbers were collected (files in `packages/little-gatsby-wasm/bench/`):

- `pss-timeline.mjs` spawns the build. Every 250 ms it reads `/proc/<pid>/smaps_rollup` for the whole process tree: the bin wrapper plus the re-executed build process, whose worker threads live inside it. It timestamps every log line and maps each sample to the step that finishes next. Steps finish with `success <step>`; the warm classify step prints `0.000s` while its work runs before that line.
- `heap-probe.mjs` is preloaded with `NODE_OPTIONS=--import`, so it runs in the main thread and in every worker thread without changing `packages/little-gatsby/src`. Every 250 ms it logs `v8.getHeapStatistics()` of its own isolate, which gives the per-thread split. On request it writes `v8.writeHeapSnapshot()` of its own isolate, which is how the worker snapshots were taken.
- `--trace-gc` is passed as a node argument; the wrapper forwards it. It gives each isolate's largest heap before a GC, which catches peaks while a thread blocks its event loop and the probe cannot sample.
- `heap-analyze.mjs` is a streaming `.heapsnapshot` reader. Nodes and edges go into typed arrays, so 1 GB snapshots take about 25 s. It computes:
  - Lengauer-Tarjan dominators and retained sizes, plus a class summary.
  - **Ownership attribution**: every module or closure variable that holds at least 1 MB, plus one level of its properties (for example `LogFileDataStore.addresses` or `state.pages`), claims the nodes it reaches, in priority order. The order is the logfile index first, then `state.*`, then the rest by size. Each node is counted once. This matters because ids and digests are shared between Maps, and dominator retained sizes would show only the hash tables.
- `heap-summary.mjs` groups the ownership results into the categories below. Its output is in `results/heap-attribution.json`. The timelines are in `results/pss-api-{100k,400k}-{cold,warm}.json`.
- Runs with snapshots (`pss-*-snap*.json`) were separate builds. A snapshot forces a full GC, pauses the thread for 15–40 s, and leaves the process about 1–4 GB larger, so **the PSS of those runs is not meaningful**. Only their snapshots are used.

## 1. Peak PSS, the phase that sets it, and the per-thread split

| scale · scenario |    wall |      peak PSS (anon) |      at | phase of the peak                                                                    | V8 heap at the peak, used / committed MB (main · w1 · w2 · w3) | not V8 heap¹ |
| ---------------- | ------: | -------------------: | ------: | ------------------------------------------------------------------------------------ | -------------------------------------------------------------- | -----------: |
| 100k cold        |  37.7 s | **1,513 MB** (1,472) |  36.8 s | end of the page phase: list and tag pages in the workers (last ~5% of pages)         | 175/209 · 258/325 · 284/348 · 246/338 (+65 external)           |       228 MB |
| 100k warm        |   8.9 s |   **1,019 MB** (979) |   8.3 s | finalize: `writeHtml` / `writeQueryState` (`JSON.stringify` of the whole QueryState) | main 344/625 (739 before GC), +23 external                     |       371 MB |
| 400k cold        | 156.7 s | **3,367 MB** (3,327) | 154.0 s | end of the page phase: list and tag pages in the workers                             | 612/773 · 423/746 · 538/786 · 305/444 (+87 external)           |       531 MB |
| 400k warm        |  46.4 s | **2,378 MB** (2,338) |  45.8 s | finalize: `writeHtml` / `writeQueryState`                                            | main 1,283/1,353, +98 external                                 |       927 MB |

¹ PSS minus (committed V8 heap + external) of all threads. This is native memory: Rolldown and Vite run in-process (in the warm 400k build this share grows from about 360 MB to 770–930 MB across the Vite step), plus glibc arenas that keep freed memory, thread stacks and Node/ICU. Page cache is not included: `Pss_File` is about 40 MB.

For comparison, the earlier `measure.mjs` baseline (100 ms sampler, no probe) gave peaks of 1,489, 826, 3,039 and 2,687 MB. Peaks of single runs vary by about ±10–20%, mostly with GC timing.

### Peak PSS per phase (MB)

| phase                                             | 100k cold | 100k warm | 400k cold |    400k warm |
| ------------------------------------------------- | --------: | --------: | --------: | -----------: |
| source and transform nodes                        |       224 |       219 |       437 |          383 |
| createPages                                       |       646 |       615 |     2,154 |        2,006 |
| Vite + Rolldown bundles (cold: after createPages) |       690 |         – |     2,503 | (concurrent) |
| warm classify ("run page queries", 0 queries)     |         – |       723 |         – |        2,230 |
| page phase: plateau while post pages run (median) |       780 |         – |     1,681 |            – |
| page phase: list and tag tail (peak)              | **1,513** |         – | **3,367** |            – |
| warm "build static HTML" (skip loop)              |         – |       898 |         – |        2,369 |
| finalize: state writes and onPostBuild            |       548 | **1,019** |     1,506 |    **2,378** |

The phase that sets the peak:

- **Cold builds** peak in the last ~5% of the page phase. At that point the workers run the `list` queries (`allPost(sort: {date: DESC}, skip, limit)`) and the `tag` queries (`allPost(filter: {tags: {in: [$tag]}}, sort: {date: DESC}, limit: 50)`). Each worker then builds the whole-type sorted projections of the query engine: `lazyViewCache` at 400k, `slimSets` plus `lazyViewCache` at 100k.
  - Worker heaps go from about 160 MB to 450–790 MB committed in roughly 5 s (100k: 100 → 330 MB).
  - Process PSS doubles: 400k 1,770 → 3,367 MB; 100k 796 → 1,513 MB.
- **Second-highest cold point**: the end of createPages and the Vite step at 400k. The main isolate reached 2,191 MB before a GC at 27.3 s, but its live heap after a full GC was only 541 MB. That gap is GC lag.
- **Warm builds** peak in finalize. `writeQueryState` (build/incremental.ts:80-82) stringifies the whole QueryState into one string while `state.pages`, QueryState, both HtmlStates and `queryHashes` are all still live. At 100k that string, still held by the pending `fs.promises.writeFile`, was 142 MB in the snapshot (about 1,490 B/page). At 400k it is roughly 4×.

## 2. Live heap attribution (snapshots, after full GC)

`MB · B/node · B/page` is the owned size divided by 95,227 or 380,939 nodes and by 100,003 or 400,001 pages. The "replaced by" column follows `spike-plan.json`. Full tables, with every snapshot and its parts, are in `results/heap-attribution.json`.

### Main thread

| structure                                                                                                                       | replaced by                        | 100k cold, end of createPages (183 MB live) | 400k cold, end of createPages (541 MB live) | 100k cold, page phase (165 MB) |       400k warm, after classify (658 MB) | 400k warm, before state writes (667 MB) |
| ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------------------------: | ------------------------------------------: | -----------------------------: | ---------------------------------------: | --------------------------------------: |
| logfile index Maps: `addresses`, `byType`, `digests`, `owners`, cold-only `changed`/`appended`; `parents` is empty on this site | **lg-node-index**                  |                        28.9 MB · 318 B/node |                       115.6 MB · 318 B/node |                     23.9 · 263 |                              107.3 · 295 |                             107.3 · 295 |
| ↳ `addresses` (id → address, with the id strings)                                                                               | lg-node-index                      |                                  10.0 · 110 |                                  40.2 · 111 |                     10.0 · 110 |                               45.3 · 125 |                              45.3 · 125 |
| ↳ `digests` (id → 32-hex digest)                                                                                                | lg-node-index                      |                                    7.9 · 87 |                                   31.4 · 87 |                       7.9 · 87 |                               38.0 · 105 |                              38.0 · 105 |
| ↳ `owners` / `byType` / `changed`+`appended`                                                                                    | lg-node-index                      |                             3.5 / 2.5 / 5.0 |                          14.0 / 10.0 / 20.0 |                  3.5 / 2.5 / – |                          14.0 / 10.0 / – |                         14.0 / 10.0 / – |
| `nodeChanges` (redux/node-changes.ts: id → [old, new] digest; cleared before the page phase)                                    | **lg-node-index / lg-incremental** |                           12.2 · 135 B/node |                           48.9 · 135 B/node |                              – |                                        – |                                       – |
| query-engine `lazyViewCache` + ResultCache (views built for the createPages queries)                                            | **lg-columns**                     |                           29.6 · 326 B/node |                          121.5 · 335 B/node |                   – (released) |                                        – |                                       – |
| QueryState: `nextQueries.pages` (per-page deps) + `.nodes` (node → pages)                                                       | **lg-incremental**                 |                                           – |                                           – |              14.7 · 154 B/page |            202.9 · 532 B/page (124 + 79) |                      202.9 · 532 B/page |
| HtmlState `previous.pages` / `nextState.pages` + `queryHashes`                                                                  | **lg-incremental**                 |                                           – |                                           – |                7.8 · 82 B/page |                        62.4 · 164 B/page |        98.6 · 259 B/page (36 + 36 + 26) |
| `writeQueryState` JSON string, in flight (100k warm, finalize)                                                                  | **lg-incremental** (binary image)  |                                             |                                             |                                | 142 MB at 100k · 1,490 B/page, transient |                                         |
| `state.pages` (page objects, context, path, component name)                                                                     | stays JS                           |                           41.0 · 430 B/page |                          162.5 · 426 B/page |                     41.6 · 437 |                              170.2 · 446 |                             170.2 · 446 |
| other redux state (`components` with page Sets, `nodesTouched`)                                                                 | stays JS                           |                                    5.8 · 61 |                                   21.3 · 56 |                       3.3 · 35 |                                11.3 · 30 |                               11.3 · 30 |
| NodeCache (decoded full nodes, msgpackr; bounded)                                                                               | stays JS                           |                                        15.5 |                                        17.5 |                              – |                                     17.5 |                                    17.5 |
| page-phase queue (`queries` Map, `items`)                                                                                       | stays JS                           |                                           – |                                           – |              10.6 · 111 B/page |                                        – |                                       – |
| logfile I/O buffers, a dependency's 16 MB `WebAssembly.Memory`, code and module sources, everything else                        | stays JS                           |                                          50 |                                          54 |                             63 |                                       87 |                                      59 |
| **sum the crates replace**                                                                                                      |                                    |              **70.8 MB (39%) · 742 B/page** |             **286.0 MB (53%) · 750 B/page** |    **46.5 (28%) · 487 B/page** |             **372.6 (57%) · 977 B/page** |          **408.8 (61%) · 1,072 B/page** |

Notes:

- **React/SSR bundle** and **graphql** objects are under "everything else" in the main thread: code plus module sources total about 25 MB at both scales. They do not grow with the page count.
- **msgpackr** structures are small: `Packr` and `Unpackr` retain about 3 MB. Its cost shows up indirectly: page `context.id` and decoded node strings are **sliced strings** (32 B) whose parent is msgpackr's whole decoded record string (about 120 B). At 400k this costs 55 MB in `state.pages` (144 B/page) where a flat id would take 56 B/page. A JS-only fix, for example flattening the id on createPage, would save about 35 MB at 400k. The worker `addresses` keys show the same effect: they are slices of 6 KB chunk strings.
- The 400k main thread during the page phase was not snapshotted. Its probe heap was 450–610 MB used / 670–800 MB committed, which is consistent with 4× the 100k page-phase snapshot plus GC lag.

### Query worker (each of the 3 workers holds its own copy)

| structure                                                                                                                | replaced by       | 100k, post pages (45 MB live) | 100k, list + tag tail (227 MB live) | 400k, post pages (85 MB) | 400k, list pages begin (208 MB) | 400k, list + tag tail (371 MB) |
| ------------------------------------------------------------------------------------------------------------------------ | ----------------- | ----------------------------: | ----------------------------------: | -----------------------: | ------------------------------: | -----------------------------: |
| logfile index: `addresses` + `byType` (readers have no digests or owners)                                                | **lg-node-index** |             13.8 · 152 B/node |                          13.8 · 152 |               55.3 · 152 |                      55.3 · 152 |                     55.3 · 152 |
| `slimSets` (whole-type slim node copies; under the slim budget only, so 100k)                                            | **lg-columns**    |                             – |                149.8 · 1,572 B/node |                        – |                               – |                – (over budget) |
| `lazyViewCache` (projected views; one per projection: list query 116 MB at 400k, tag query 164 MB at 400k) + ResultCache | **lg-columns**    |                             – |                   29.6 · 326 B/node |                        – |              121.5 · 335 B/node |             285.4 · 786 B/node |
| NodeCache (decoded nodes)                                                                                                | stays JS          |                           3.0 |                                 4.8 |                      3.0 |                             4.0 |                            3.7 |
| code (React, react-dom/server, SSR bundle, graphql, little-gatsby), buffers, other                                       | stays JS          |                          28.5 |                                28.5 |                     26.6 |                            27.6 |                           27.0 |
| **sum the crates replace**                                                                                               |                   |                **13.8 (30%)** |      **193.2 (85%) · 2,128 B/node** |           **55.3 (65%)** |                 **176.8 (85%)** |   **340.7 (92%) · 938 B/node** |

Workers commit about 2× their live heap. At the 400k peak the committed heaps were 444–786 MB for 208–371 MB live. While post pages run they are about 160 MB committed for 85 MB live.

## 3. What this means for the spike

- **The cold peak is set by lg-columns' domain.** The query engine's whole-type views and slim copies are about 280–340 MB live per worker at the 400k tail (786 B/node, 3 copies), and about twice that committed. That accounts for the jump from 1.7 GB to 3.4 GB at 400k, and from 0.8 to 1.5 GB at 100k. Typed columns shared per worker (or one shared image), with ordinal sort orders, would remove most of it. The page-phase PSS would then stay near its post-page plateau (about 1.7 GB at 400k, 0.8 GB at 100k). The cold peak would then be the end of createPages and Vite: about 2.2–2.5 GB at 400k, 0.65–0.7 GB at 100k. That part is main-thread GC lag over 541 MB of live heap, plus Rolldown's native memory.
- **The warm peak is set by lg-incremental's domain.** QueryState, the two HtmlStates and `queryHashes` are 1,072 B/page live: 409 MB of the 667 MB live main heap at 400k (61%). On top of that, finalize serializes QueryState as one JSON string, about 1.5 KB/page transient. A compact page-row table and a binary state image remove both.
- **lg-node-index** replaces 295–318 B/node in the main thread and 152 B/node in each worker: at 400k, 107–116 MB plus 3 × 55 MB, about 280 MB in total. `nodeChanges` (135 B/node) exists in cold builds until the page phase.
- **What stays JS:** `state.pages` at 426–446 B/page (the plan keeps it a JS Map), other redux state at 30–60 B/page, the bounded NodeCache at 15–18 MB, and per-thread code at about 25–30 MB. At the 400k scale, native memory outside the V8 heap is 0.5–0.9 GB: Rolldown, glibc arenas, stacks.
