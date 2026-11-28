# lg-runtime: loader, boundary ABI and shared-memory gate

This crate is a probe. It replaces no little-gatsby code. It has two jobs:

1. Measure what the JS to WASM boundary costs, using the loader and ABI that the other shims follow.
2. Decide whether one shared `WebAssembly.Memory` across worker threads can work. If it can, the
   main thread's "persist data for the query workers" step (`build/index.ts`) and the worker's
   `ds.load()` (`bootstrap.ts`) could become `seal` and `attach`.

## Builds

| mode                                   | target                   | file                                  | build                               |
| -------------------------------------- | ------------------------ | ------------------------------------- | ----------------------------------- |
| private (default, the shipping design) | `wasm32-unknown-unknown` | `dist/lg-runtime.wasm` (37 KB)        | `node scripts/build.mjs lg-runtime` |
| shared (behind this gate)              | `wasm32-wasip1-threads`  | `dist/lg-runtime-shared.wasm` (74 KB) | `node scripts/build-shared.mjs`     |

How the shared build is set up:

- `scripts/build-shared.mjs` passes `CARGO_ENCODED_RUSTFLAGS` with
  `--import-memory --shared-memory --max-memory=4294967296` and exports `__stack_pointer`,
  `__tls_base`, `__tls_size`, `__tls_align`, `__wasm_init_tls` and `__heap_base`.
- The target dir is `crates/target/lg-runtime-shared`.
- It needs `rustup target add wasm32-wasip1-threads`.
- Its imports are `env.memory`, `env.host_panic` and 6 `wasi_snapshot_preview1` functions, all
  stubbed in `src/runtime.mjs`. `node:wasi` is not used.

The code picks a mode with `cfg(target_os = "wasi")`. `cfg(target_feature = "atomics")` cannot be
used because it is not a stable cfg (see Caveats).

Native parity tests:

```
cd crates && cargo test --release -p lg-runtime --target-dir target/lg-runtime
```

## ABI (exports; i32/f64 only)

| export                                                                                                                    | what                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lg_scratch_in/out`, `lg_alloc/lg_free`, `lg_bytes_in_use/committed`                                                      | Standard ABI. In the private build these come from `lg_abi::export_abi!()`. In the shared build they are defined here, with **per-thread** scratch regions held in thread-locals. |
| `lg_thread_release()`                                                                                                     | Shared build only. Frees this thread's 2 MiB of scratch, its result buffer and its pin. A worker calls it before it exits.                                                        |
| `lg_runtime_init()`                                                                                                       | Installs a panic hook that reports through `env.host_panic(ptr, len)`.                                                                                                            |
| `lg_nop()`                                                                                                                | Measures the cost of one crossing.                                                                                                                                                |
| `probe_reset(cap)`, `probe_hash_insert(n)`, `probe_hash_insert_cols(n)`                                                   | A toy open-addressed table over byte-string ids. Ordinals are dense and follow insertion order.                                                                                   |
| `probe_lookup(ptr, len) -> f64`                                                                                           | Returns the ordinal, or -1.                                                                                                                                                       |
| `lookup_batch(n)`, `lookup_batch_cols(n)`                                                                                 | Reads `n` packed ids from `scratch_in` and writes `n` f64 to `scratch_out`.                                                                                                       |
| `slice_ordinals(n) -> ptr`                                                                                                | Writes `[ptr, len]` to `scratch_out`. The result buffer is per thread. JS reads it as a `Uint32Array` view.                                                                       |
| `grow_test(pages) -> ptr`, `grow_free()`, `region_sum`, `region_check`                                                    | Grow the memory through the allocator, fill it with a pattern, and touch or verify it.                                                                                            |
| `alloc_stress(n, seed, tag) -> corrupted`                                                                                 | Allocator stress with a ring of 64 live blocks that are verified before they are freed.                                                                                           |
| `kv_reset/kv_put/kv_fill`, `seal(gen)`, `sealed_gen`, `pin`, `unpin`, `pinned_gen`, `kv_get`, `kv_check`, `retired_count` | Sealed generations. These exist in the shared build and natively, not in the private build.                                                                                       |

There are two packed string formats, both little-endian:

- interleaved `[u32 count]([u32 len][utf8])*`. This is `Core.encodeStrings`.
- columnar `[u32 count][u32 len]*count[utf8...]`. This is `encodeStringsColumnar` in
  `src/runtime.mjs`. It does one `encodeInto` over the joined batch. For ASCII batches the lengths
  are the UTF-16 lengths, otherwise the batch is re-encoded string by string (review fix: a
  high surrogate ending one id and a low surrogate starting the next fused into one 4-byte
  sequence in the joined encoding, which desynchronised every following length). Ill-formed
  strings (lone surrogates) are encoded as WTF-8, so `"x\ud800"` and `"x\ufffd"` stay distinct
  keys as in a JS Map (TextEncoder alone maps both to U+FFFD). The interleaved
  `Core.encodeStrings` path of abi.mjs is still lossy here.

### Sealed generations (`src/snapshot.rs`)

The main thread writes into a staging table. `seal(g)` copies staging into an immutable
`Snapshot{gen, data}` and publishes it with an `AtomicPtr` swap (SeqCst).

A reader calls `pin()`. It stores the loaded pointer in its own _hazard slot_ (one `AtomicPtr` per
reader thread, at most `MAX_READERS = 64`, claimed on first pin and given back by
`lg_thread_release`), then re-checks that the snapshot is still current, and retries otherwise. It
never touches the snapshot before that check. The reader then reads only its pinned snapshot, so
later staging writes stay invisible to it.

A superseded snapshot goes on a retired list under a mutex. It is freed by a later `seal` once no
hazard slot holds it. The read path takes no lock.

(Review fix: the first version incremented a pin count stored _inside_ the snapshot after loading
the pointer. A seal between the load and the increment could free the snapshot, so the increment
wrote to freed memory; with address reuse the re-check could even pass on an ABA pointer. The
tests did not catch it because the window is a few instructions wide.)

### The probe table contract in shared mode

Only one thread writes the table (the main thread), and only before it publishes the table with a
happens-before edge (`seal`, or an `Atomics.store`/`postMessage`). After that the table is
read-only. This is the sealed-generation discipline without a lock per lookup.

## JS (packages/little-gatsby-wasm/src)

- `runtime.mjs`
  - `loadCore({crate, shared})` in the main thread. It compiles once. In shared mode it creates
    `new WebAssembly.Memory({initial: 256, maximum: 65536, shared: true})`.
  - `core.workerData(slot)` returns `{mode, module, memory, stackTop, tlsBase, ...}`. In shared
    mode it allocates a 1 MiB stack and a TLS block in the shared heap; `core.releaseWorker(d)`
    frees them.
  - `attachCore(workerData)` runs in a worker. It instantiates the module on the shared memory,
    sets `__stack_pointer`, then calls `__wasm_init_tls(tlsBase)` before any other call, then
    `lg_runtime_init`. `core.detach()` calls `lg_thread_release`.
  - Helpers: `wasiStub`, `encodeStringsColumnar`, `probeInsert`, `makeLookup`, `lookupBatch`,
    `sliceOrdinals`, `str` (with a copy fallback for shared views when TextDecoder rejects them;
    it does not on Node 22 or Bun).
  - Every core is a `Core` from `abi.mjs`. For imported memory, `Object.create(Core.prototype)` is
    used, because `Core`'s constructor cannot import a memory or wasi.
- `runtime-memory.mjs` handles WASM-bytes accounting for the governor. It is documented here and
  not wired in.
  - It proposes a 5th control slot, `WorkerControl.WASM = 4` (`CONTROL_SLOTS` becomes 5). Each
    worker stores its committed WASM MB there, next to `HEAP`.
  - `budgetRatio = (V8 used heap + WASM committed) / budget`.
  - `heapRatio` against `heap_size_limit` stays V8-only, because WASM does not count toward V8's
    limit.
  - A shared memory is counted once, by its owner.

## Parity status

**Native (`cargo test`): 7/7 pass.**

- The probe table matches `HashMap` for 400k ids, including misses, duplicates and empty or short
  keys.
- ABI insert, lookup, batch and slice.
- The columnar format equals the interleaved one, including non-ASCII ids.
- Grow regions keep their pattern and are freed.
- Concurrent `alloc_stress`: 4 std threads, 1M allocations, 0 corrupted, no leak.
- Sealed-generation isolation: 3 readers, 60 generations.
- Deterministic hash.

**JS (`bench/runtime-parity.mjs`, real `createNodeId` ids, n = 400k): 8/8 pass on Node 22.23.5,
and 8/8 pass on Bun 1.4.4.** Results are in `bench/results/runtime-parity-{node,bun}.json`.

1. probe_lookup:
   - The private and shared builds each match a JS Map on 420,002 queries, both for single lookups
     and for 500-id batches in both packings.
   - The private build equals the shared build.
   - Non-ASCII ids, including emoji and lone surrogates, go through the columnar packing correctly.
   - A worker reading the main thread's table in shared memory agrees on 11,352 sampled queries.
2. Four threads (main + 3 worker_threads) on one shared memory:
   - 1M concurrent allocations: 0 corrupted, a bytes-in-use delta of 0 after `detach()`.
   - The memory grows by about 400 MB (353 to 6,849 pages) in 32 steps while the workers read
     through refreshed views: 0 torn reads, about 1M reads per worker, and about 32 refreshes each.
3. After `seal(1)` a worker sees exactly gen 1. Unsealed staging writes stay invisible, and the
   pinned generation does not change after `seal(2)` until the worker re-pins. While 199 more
   generations are sealed and about 900–2,100 re-pins per worker run, no reader ever sees a mixed
   or backward generation. All 200 retired snapshots are freed.

## Go/no-go (smoke, n = 20,000 ids, 1 run on a loaded machine; full scale is pending)

| criterion                                                   | result                                                                                                                                                                                                                                          |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| lookup ≤ 250 ns, including encodeInto and the refresh check | **pass at 20k only** (111–167 ns). **Fails at 400k** (review, 1 run: 255–320 ns private, 290–375 ns shared, vs Map.get 105–117 ns; cache misses on slots + offs + id bytes dominate once the table is ~23 MB). 100k is borderline (200–360 ns). |
| shared mode works on Node 22                                | **pass**, and on Bun 1.4.4 too.                                                                                                                                                                                                                 |

Context for those numbers, and for using them in the other crates:

**Lookups.**

- One `Map.get` costs about 30 ns. A single-id crossing is 4–5× slower:
  - encodeInto of 36 B is about 25 ns;
  - the lookup in WASM is about 25 ns after the u64-word compare fix;
  - the call is about 3 ns private and 7 ns shared.
- A 500-id `lookup_batch` costs about 70 ns per id in isolation (145–187 ns in the smoke run).
- So per-id lookups that are hot should stay in a JS Map, or be removed by the design: return
  ordinals and do not look ids up. WASM pays off for bulk and memory work, not for each id.

**Memory of the id index.** (Review: at 400k the probe table is 23.3 MB in use and its committed
delta is 23.4 MB, vs a Map of 14.0 MB over id strings that stay alive anyway: the table is 1.7x
_bigger_ than the Map whenever callers look ids up by string. The "incl. the id strings" row is
hypothetical. `probe_reset` used to build the new table before dropping the old one, which doubled
the committed memory on every rebuild; fixed.)

- The table copies the id bytes, so it is larger than a JS Map alone: 1.27 MB vs 0.88 MB at 20k
  ids, when the id strings are alive anyway.
- It is about 1.7× smaller than Map plus the id strings (2.15 MB), if JS keeps only ordinals.

**Result lists.**

- A `Uint32Array` view of n = 20k ordinals costs 3–6 µs, against 370 µs to build a `string[]`.
- Mapping the ordinals back to id strings costs about 570 µs, so it is only a win if callers
  consume ordinals.

**SharedArrayBuffer-backed views.** `TextEncoder.encodeInto`, `TextDecoder.decode`,
`fs.readSync(fd, sharedView)` and `msgpackr.unpack` all accept them on Node 22, at the same cost
as plain buffers.

**PSS of main + 3 workers holding a 200 MB region.**

- 4 private copies: 864 MB. 1 shared region: 263 MB. A baseline with no region: 67 MB.
- So shared memory saves (threads − 1) × region, as expected.

**Instantiation per worker** (private / shared):

- Instantiating the Module from `workerData` takes 0.07 / 0.18 ms.
- A full attach, including stack and TLS setup, init and the 2 MiB of scratch, takes 1.0 / 0.5 ms.
- Compiling the bytes again in the worker takes only 0.1 ms, because V8 reuses its in-process
  native module cache. Passing the Module mainly saves the file read; for a 37–74 KB module it is
  not a speed item.

**View refresh.**

- The check costs 10 ns (private) and 16 ns (shared).
- Rebuilding the 4 views after a grow costs about 100 ns.

## Left out / simplifications

- The probe table is a toy: ids are stored as UTF-8 bytes, not as 16-byte binary UUIDs, and there
  is no delete.
- The snapshot store is a toy `u32 -> u32` array.
- Real seal/attach of the node index (lg-node-index) is not done. This crate shows that the
  primitive works.
- Integration into `query-workers.ts` and the governor is not done (see `runtime-memory.mjs`).
- `host_pread` (fs.readSync on a view of the shared buffer as a WASM import) is not built. The
  bench shows that `fs.readSync` accepts shared views.
- There is no debug assertion that catches a cached view held across a growing call.
- The PSS test uses a synthetic 200 MB region, not real index data.

## Caveats

- **Skeleton, `export_abi!`.** Its scratch regions are process-global `static mut`, which is unsafe
  once several instances share one memory, so the shared build defines its own per-thread ABI.
  `leak_region` allocates a `Vec<u8>`, which guarantees only 1-byte alignment. dlmalloc returns
  8-aligned blocks in practice, and `encodeStringsColumnar` asserts 4-alignment.
- **Skeleton, `Core`.** Its constructor cannot import a memory or a wasi module, which is worked
  around with `Object.create(Core.prototype)`. `Core.encodeStrings` creates one `subarray` per
  string; the columnar packing measured 0–20% faster per id.
- **`cfg(target_feature = "atomics")` is never set on stable Rust** for wasm32-wasip1-threads,
  because the feature is unstable. That cfg silently compiled the shared build with the global
  scratch ABI and without the seal exports. The crate now uses `cfg(target_os = "wasi")`. Cargo
  warns "unstable feature specified for -Ctarget-feature: atomics"; this is harmless, because
  atomics is the target's default.
- **A thread-local with a destructor hung the thread in the shared build.** A `RefCell<Vec>` in
  `thread_local!` hung on its first use. The likely cause is TLS-destructor registration with no
  pthread runtime, since the instances are driven from JS. Thread-locals here hold only `Cell`s of
  plain values, with leaked buffers that `lg_thread_release` frees. Other crates that go shared
  need the same rule.
- **Main-thread blocking.** In the shared build, a `std::sync::Mutex` uses `memory.atomic.wait`.
  This is allowed on Node's and Bun's main thread, but a contended lock there blocks the event
  loop. Only `seal` and the retired list take locks, never the read path.
- **WASM memory never shrinks.** `grow_free` returns bytes to the allocator, but
  `lg_bytes_committed` stays. In shared mode `lg_bytes_in_use` is process-wide, not per thread.
- **The smoke numbers come from a shared, loaded machine with 1 run each.**
