# Experiment: the worker and thread logic in Rust + WebAssembly

Should the logic that runs goatly's query workers – the pool's work queue, the memory governor, the
heap guard – move from TypeScript into `goatly-data.wasm`, next to the page queries that already run
there ([Page queries in WebAssembly](architecture-wasm-data.md))? One part was built and measured,
the others were measured as they are.

**Outcome: don't move it.** The work queue was prototyped in Rust on a shared memory and works, but
it saves about a millisecond per batch of 50 pages – 1–2% of a worker's time, not visible in the
build time, and nothing in garbage collection or memory – and the same queue in plain JS on a `SharedArrayBuffer` is as fast. The decision logic
costs microseconds a second. What does pay is what the WASM data side already does: keeping node
data out of the workers' V8 heaps, by running more page queries there.

| Candidate                                        | What was done                                                 | Result                                                                                                              | Recommendation                                                               |
| ------------------------------------------------ | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| 1. Work queue and claims in a shared WASM memory | Prototype, opt-in (`GOATLY_SHARED_QUEUE=1`), 56 e2e tests     | A worker waits 0.2–0.3 ms instead of 1.1–2.0 ms for its next batch; step time unchanged (4.5–4.8 s vs 4.4–4.7 s)    | Don't ship. If a queue in shared memory is wanted later: in TypeScript       |
| 2. Decision logic (governor, heap guard) in Rust | Timed as it is; not ported                                    | 2.6 µs per governor step, 4 times a second; 39 ns per heap check                                                    | Don't move: nothing to gain, and goatly has to run without the module anyway |
| 3. Per-worker query data out of the V8 heaps     | Measured on the benchmark site; estimated; nothing prototyped | Queries in WASM instead of JS: step 4.4–4.7 s instead of 5.9–7.0 s, peak RSS 0.82 GB instead of 1.36 GB (3 workers) | Go on here: more queries in WASM – see the estimate                          |

**On this branch the shared work queue is always on.** Every build with query workers takes its
pages from the queue; there is no switch. The message protocol is left only for builds that can't
load `goatly-data.wasm` (not built, or no shared WebAssembly memory). The measurements below were
taken on the branch `claude/wasm-worker-scheduling-experiment`, where `GOATLY_SHARED_QUEUE=1`
selected the queue and messages were the default – that is where the two can be compared.

## Contents

- [What limits the design](#what-limits-the-design)
- [The prototype: a shared work queue](#the-prototype-a-shared-work-queue)
- [Measurements](#measurements)
- [What got simpler, what got harder](#what-got-simpler-what-got-harder)
- [The decision logic in Rust](#the-decision-logic-in-rust)
- [Per-worker data out of the V8 heaps](#per-worker-data-out-of-the-v8-heaps)
- [Not measured](#not-measured)
- [Reproducing it](#reproducing-it)

## What limits the design

- A WASM module can't start OS threads in Node or Bun: a "WASM thread" is a `worker_threads` Worker
  that instantiates the module on the shared memory. Threads stay as expensive as they are; WASM
  can own state and logic that all of them reach.
- Rendering (React SSR) and plugin resolvers are JS, and every batch's results – query records,
  dependencies, HTML digests – end up in the main thread's JS state. So a worker still posts one
  message per batch; only the way _to_ the worker can change.
- goatly runs without the module: `pnpm build` skips `goatly-data.wasm` without Rust, a runtime may
  have no shared WebAssembly memory, and a custom datastore has no image for it. Logic that moves
  into the module either makes it mandatory, or exists twice.

## The prototype: a shared work queue

Today the main thread hands out the pages: one message per batch to a worker, one reply, and from
that reply the next batch (`build/query-workers.ts`). It always knows which pages a worker holds,
because it sent them.

With the queue (when it was measured: `GOATLY_SHARED_QUEUE=1`; on this branch: always) the
workers take their batches themselves:

```
main thread                                      query worker
───────────                                      ────────────
items ── v8.serialize, once ──► shared memory:   take(): compare-and-swap owner[i] FREE → seat
  owner[i] per item (u16), a record per worker     decode its items from the shared memory
"attach" (its seat), once                        queries, render, write (as before)
                                 ◄── results ──  one message per batch, no reply
done(i) per item                                 turn the event loop, take the next batch
a worker is gone: stop(seat), held(seat) → requeue(i, level), "wake" the others
```

- `packages/goatly-wasm/crate/src/sched.rs` (370 lines and tests): the queue. `owner[i]` is the
  truth about a page – free, held by a seat, waiting to be built again at an attempt level, or
  done. Atomics only: no lock a terminated thread could hold, no allocation in a worker. It has a
  memory of its own, not the node store's, so a worker can be terminated at any time (the node
  store needs call gates for that, [decision 12](architecture-wasm-data.md#12-worker-lifecycle-call-gates-and-freed-thread-buffers)).
- `packages/goatly-wasm/src/runtime.ts`: `createSchedHost`, `attachSched` (210 lines).
- `build/query-workers.ts` (+290 lines): with the queue, `dispatch` sends only the render job, the
  seat and "finish"; a batch's results arrive as `results`; when a worker is gone, the pages it
  held come from the queue (`seize`, `releaseSeat`). Everything else – retries in smaller batches,
  the governor's tick, shedding, retiring, the final accounting – is the code that was there.
- `build/query-worker.ts` (+225 lines): `step()` takes a batch, or renders buffered pages, and
  sizes its batches itself. The batch code is shared with the message path (`queryBatch`,
  `flushPaths`).
- `build/shared-queue.ts`: loads the queue. Without the module the build uses messages.

The message path is unchanged in behaviour: its batch code moved into two functions the queue's
path shares.

`GOATLY_DISPATCH_STATS=1` prints, for either path, how long workers waited for a batch that
followed another directly, and what the pool cost the main thread.

## Measurements

`examples/benchmark-api`, 8,000 posts of the large profile (8,652 pages), cold builds, 3 workers
(`GOATLY_WORKERS=3`), 4 CPUs, 16 GB, Node 22.23.5, Linux. Four runs per variant, the variants
interleaved; a range is of those runs. `public/` was on tmpfs: creating a file on this machine's
disk took 1–8 ms, depending on the minute, and the same variant took 5.3–9.7 s there. The output of
both paths is identical (the same hash over all 17,315 files of `public/`).

Step "run page queries and build static HTML":

|                                                      | Messages    | Shared queue |
| ---------------------------------------------------- | ----------- | ------------ |
| **Page queries in WASM** – the step                  | 4.43–4.67 s | 4.46–4.79 s  |
| a worker's wait for its next batch                   | 1.1–2.0 ms  | 0.2–0.3 ms   |
| all waits of the 3 workers (173–188 batches)         | 196–368 ms  | 37–60 ms     |
| longest wait                                         | 9–44 ms     | 1–6 ms       |
| main thread: in the pool's message handlers          | 58–85 ms    | 24–28 ms     |
| main thread: CPU time during the run                 | 178–204 ms  | 171–193 ms   |
| **Page queries in JS** (`GOATLY_WASM_DATA=0`) – step | 5.90–7.00 s | 6.41–6.71 s  |
| a worker's wait for its next batch                   | 1.2–1.3 ms  | 0.2–0.3 ms   |
| all waits of the 3 workers (172–173 batches)         | 211–219 ms  | 38–51 ms     |
| main thread: in the pool's message handlers          | 56–64 ms    | 26–34 ms     |
| main thread: CPU time during the run                 | 188–211 ms  | 195–220 ms   |

- The workers wait less: about 150–300 ms in total, 50–100 ms per worker, of the 4.2 s each of them
  works. That is 1–2% of the step, less than two runs of one variant differ by (0.2–0.4 s), and the
  step times show no difference.
- The main thread is not relieved: it spends 6–10% of the run busy either way, most of it receiving
  the results, which still arrive by message.
- In a build the workers never collided: 176 takes, 0 pages another worker took first.

What a batch of 50 pages costs to hand over, alone (`packages/goatly-wasm/scripts/bench-sched.mjs`,
100,000 items of 322 bytes):

|                                                                       | Per batch |
| --------------------------------------------------------------------- | --------- |
| `take` in WASM (a call, 50 compare-and-swaps, the claim copied out)   | 2.0 µs    |
| the same queue in JS, `Atomics` on a `SharedArrayBuffer`              | 0.7 µs    |
| decoding its 50 items from the shared memory (`v8.deserialize`)       | 294 µs    |
| a message round trip with those items and the reply, idle main thread | 299 µs    |
| a round trip of two empty messages                                    | 44 µs     |
| 3 threads that only take, at the same time                            | 12.8 µs   |

- Taking is free either way, and what the queue saves is not the round trip – with an idle main
  thread, decoding the items costs as much as the round trip did – but the wait for a main thread
  that is doing something else (in a build: 1.1–2.0 ms instead of 0.3 ms).
- Rust adds nothing here: the queue is a few compare-and-swaps, and JS does them without crossing
  into WASM.
- Threads that do nothing but take lose 87% of their compare-and-swaps to each other (every thread
  scans from the same place). A build doesn't look like that – a batch takes 70 ms to build – but a
  queue for many more workers would claim a range with one compare-and-swap, which needs another
  answer to "the thread died between the claim and writing down what it claimed".

### Garbage collection and memory

The same builds, three more runs per variant (`GOATLY_DISPATCH_STATS=1` prints these too): the
time V8's own collections paused the workers, the most heap a worker had in use after a batch, the
main thread's collections during the run, and the build's peak RSS.

|                                             | Messages       | Shared queue   |
| ------------------------------------------- | -------------- | -------------- |
| **Page queries in JS** – workers' GC time   | 3.01–3.25 s    | 3.12–3.29 s    |
| a worker's heap after a batch, at most      | 132–135 MB     | 132–144 MB     |
| main thread: collections during the run     | 11, 52–67 ms   | 8–9, 62–145 ms |
| peak RSS                                    | 1,178–1,321 MB | 1,313–1,326 MB |
| **Page queries in WASM** – workers' GC time | 1.21–1.25 s    | 1.25–1.31 s    |
| a worker's heap after a batch, at most      | 67–69 MB       | 65–106 MB      |
| main thread: collections during the run     | 9–10, 45–52 ms | 7–8, 41–56 ms  |
| peak RSS                                    | 717–772 MB     | 727–854 MB     |

The queue changes none of them. What it takes out of the V8 heaps is the hand-over itself: about
320 bytes per page that the main thread no longer clones into a message (two or three fewer
collections there, of ten), and that a worker decodes into its heap just the same. The workers'
garbage is what they build pages from – query results as JSON, parsed again for rendering, React
elements, HTML – and their live heap is the node data of page queries that run in JS. Neither is
scheduling state, which is a few bytes per page and a record per worker wherever it lives.

Where the page queries run is what moves these numbers: in WASM instead of JS the workers collect
garbage for 1.2 s instead of 3.1 s, hold 67 MB instead of 135 MB, and the build peaks at 0.75 GB
instead of 1.3 GB (see [Per-worker data out of the V8 heaps](#per-worker-data-out-of-the-v8-heaps)).

## What got simpler, what got harder

Simpler:

- Nothing was removed. The message path stays, as the fallback without the module.
- The pages exist once, in the shared memory, instead of being cloned into a message per batch. (The
  worker still decodes each one.)
- Rust's tests run the queue with real threads natively (`cargo test`): eight threads taking 200,000
  items, a seat stopped while it takes. The same in JS needs worker threads and a bundle.

Harder:

- **Knowing what a dead worker held.** With messages that is free. With claims, a thread can die
  between any two instructions, and `worker.terminate()` returns before the thread is gone. It took
  three things to lose no page: seats that are never reused (a replacement can't be confused with
  its predecessor), a stop flag with a handshake (`take` announces itself before it reads the flag,
  `stop` waits for a take in progress), and a second collection when the thread has exited. Results
  that were posted but not received are found by their owner, not by the message.
- **The event loop.** A worker that feeds itself never returns to its event loop: in the first
  version the render job – a message – arrived only after every query had run, 4 s of rendering
  "after" 1.2 s of queries. A worker has to turn its loop once per batch (`setImmediate`), also for
  the replies to jobs and the adaptive pool's "wake". So the loop turn stays; only the main
  thread's is saved.
- **Two protocols.** Batch sizing, parking before the bundles exist and flushing moved into the
  worker and exist in the pool as well. Every change to the pool has to be made and tested twice –
  the tests now run the queue (it is always on), and the message path only where the module is
  missing.
- **Debugging.** A stuck build with messages shows the unit in flight in the main thread's state.
  With the queue it is a u16 array and records in a WASM memory, read through exports.
- **The governor's view.** What it reads about a worker's batch in flight (its kind, the heap when
  it was taken, whether it is one page on its last try) had to be published by the worker into its
  record.
- **Bun, Windows, macOS.** Nothing platform-specific was added – atomics on a shared memory, no
  files – and nothing was run there: the prototype was built and tested on Linux with Node 22 only.
  `Atomics` on a `WebAssembly.Memory` and `v8.serialize` exist on Bun; whether termination inside
  `take` behaves the same there is not known.
- **The published package.** `@goatly/wasm` would carry scheduling logic that has to match goatly's
  pool exactly (the record layout is checked when a worker attaches). The two packages already move
  together at exact versions, but today the module can lag behind in function – a query it doesn't
  support runs in JS. A queue it doesn't support is a different protocol.

## The decision logic in Rust

Not ported; measured as it is, in the same script:

|                                                                         |                          |
| ----------------------------------------------------------------------- | ------------------------ |
| the memory governor's step with 8 workers (TypeScript)                  | 2.6 µs, 4 times a second |
| the heap guard's check after a batch, below its thresholds (TypeScript) | 39 ns                    |
| a call into WASM that returns a number                                  | 8 ns                     |

- There is no time to win: the governor uses about 10 µs of CPU per second of build.
- It would not be one implementation. The governor and the guard run in every build, also without
  the module, on Bun, and with page queries in JS – the cases they matter most in. They would exist
  in Rust and in TypeScript, and the model-based tests would have to hold both to the same
  decisions.
- Their inputs and effects are JS: memory samples from `/proc` and cgroups, `v8.getHeapStatistics`,
  `gc()`, dropping JS caches, starting and stopping Workers. In Rust the state machine would call
  back into JS for each of them; what stays is arithmetic.

## Per-worker data out of the V8 heaps

This is where memory and garbage collection go, and where the existing WASM data side already
works. The same benchmark site, 3 workers, `public/` on tmpfs:

|                             | Page queries in WASM (8,650 of 8,652) | Page queries in JS |
| --------------------------- | ------------------------------------- | ------------------ |
| the step (4 runs)           | 4.43–4.67 s                           | 5.90–7.00 s        |
| workers' time in queries    | 1.4–1.6 s                             | 4.6–5.9 s          |
| a worker's heap at its peak | 59–87 MB                              | 140–196 MB         |
| peak RSS of the build       | 818 MB                                | 1,359 MB           |

(The heaps and the peak RSS are of one run each, with the adaptive pool, which records them.)

Three ways to get there for the queries that run in JS today, with estimates (none was prototyped):

1. **The JS engine's caches in a shared memory, as they are.** Not possible as they are: slim
   nodes and views are JS objects, and V8 shares none between threads. They would become rows in a
   binary encoding that the JS engine reads through accessors – the design decision 1 of the WASM
   data side measured and rejected (270–390 ns per read across the boundary against 108 ns for a
   `Map.get`; a page reads hundreds of values). The parts that are typed arrays already (sort
   orders, ranks, position indexes: `Uint32Array`s) could be built once on `SharedArrayBuffer`s,
   in TypeScript, for 4 bytes per node and order – the small part.
2. **More queries lowered.** Each feature the lowering rejects today
   ([decision 5](architecture-wasm-data.md#5-wasm-by-default-js-as-the-fallback-per-query-and-per-page):
   filters with more than one predicate, filters and sorts on nested fields, interfaces and
   unions, `@dateformat` with options, `@skip`/`@include` with variables) is a lowering rule, an
   executor rule and parity fixtures: 2–5 days each, 4–6 weeks for that list. Queries with fields
   a plugin resolves stay in JS whatever is added.
3. **Filtering and sorting in WASM, resolving in JS.** What fills a JS worker's heap are the
   structures for filtering and sorting whole types (views, indexes, slim nodes), not the nodes of
   one page. A query with a plugin-resolved field could ask WASM for the ids its `findMany` selects
   – one crossing per connection, the cost decision 1 accepts – and resolve fields in JS on those
   nodes only. That needs the filter and sort fields to be plain data, a second kind of plan
   (arguments only), and the connection's dependencies recorded as the JS path records them: 2–3
   weeks to a version that can be measured. This is the slice to prototype next.

Before any of it: on the site of issue #163 only 650 of 8,652 page queries ran in WASM. `--verbose`
prints why for each query (`wasm-data: <components>: in JS: <reason>`); which of 2 and 3 is worth
building depends on those reasons.

## Not measured

- The site of issue #163 with 400,000 more nodes (750–870 MB of node data per worker): its data is
  not in the repository. On the benchmark site here the workers' heaps stay below 200 MB with
  queries in JS, so the budgets of `GOATLY_TEST_MEMORY=5200` are not tight (one run each: 7.5 s
  with messages, 6.6 s with the queue).
- More than 3 workers. With 16 workers the main thread handles five times the messages; the waits
  would grow with them, and so would what the queue saves.
- A main thread that is busy for long (a slow bundle build, many jobs). The longest wait seen with
  messages was 44 ms.
- A filesystem that is slow to create files. The queue changes nothing about writing.
- Bun, macOS, Windows.
- The adaptive pool with the queue under real memory pressure: its e2e tests pass (simulated
  memory), and one build of the benchmark site with it gave the same output.

## Reproducing it

```bash
# the comparison: on the branch claude/wasm-worker-scheduling-experiment
rustup target add wasm32-wasip1-threads && pnpm install && pnpm build
cd examples/benchmark-api
node generate.mjs 8000 --profile large && node api-server.mjs &
rm -rf .cache public
GOATLY_WORKERS=3 GOATLY_DISPATCH_STATS=1 node ../../packages/goatly/bin/goatly.js build --verbose
rm -rf .cache public
GOATLY_WORKERS=3 GOATLY_DISPATCH_STATS=1 GOATLY_SHARED_QUEUE=1 \
  node ../../packages/goatly/bin/goatly.js build --verbose

# on this branch every build uses the queue (GOATLY_DISPATCH_STATS=1 prints its waits)
node packages/goatly-wasm/scripts/bench-sched.mjs       # from the repository root
cargo test --manifest-path packages/goatly-wasm/crate/Cargo.toml sched
pnpm test
```
