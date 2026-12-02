# goatly-data

The Rust side of goatly's page queries, compiled to WebAssembly (`dist/goatly-data.wasm` of the
[`@goatly/wasm`](..) package). Why it is built this way:
[docs/architecture-wasm-data.md](../../../docs/architecture-wasm-data.md).

The main thread builds a node store from the logfile datastore's segment files and seals it in one
shared `WebAssembly.Memory`. The store holds only the fields the registered plans read. Long strings
such as `body` stay on disk and are read again for each page. Every thread that runs page queries
(the main thread, each query worker) runs on that memory. It hands over a batch of pages (plan id
and variables) and gets back, for each page, the finished `data` JSON and the page's dependencies.
That is one crossing per batch.

## Build and test

```bash
pnpm --filter @goatly/wasm build      # dist/goatly-data.wasm (wasm32-wasip1-threads) and the loader
cargo test                                  # (in this directory) unit and fixture parity tests
pnpm vitest run packages/goatly/test/wasm-data-parity.test.ts   # against goatly's runGraphQL
pnpm vitest run packages/goatly/test/wasm-data.e2e.test.ts      # whole builds, WASM vs JS
GOATLY_DATA_WRITE_FIXTURES=1 pnpm vitest run packages/goatly/test/wasm-data-parity.test.ts
                                            # rewrites tests/fixtures/ (then: pnpm fmt)
```

The build needs Rust and `rustup target add wasm32-wasip1-threads`. `../scripts/build-wasm.mjs`
passes the target features (`+atomics,+bulk-memory,+mutable-globals,…`) and the link flags of a
module on an imported shared memory that exports its thread-setup globals. The atomics feature is
not stable in rustc, which prints one warning about it.

The release profile uses `panic = "abort"`. A panic in WASM prints its message on stderr through
the WASI `fd_write` stub, then traps. JS sees the trap as a `RuntimeError: unreachable` thrown from
`runBatch`, and that thread runs its pages in JS from then on.

## Files

| File                        | Contents                                                                                                                                                                                            |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/abi.rs`                | The exports and their state: the store being built behind a Mutex, the sealed store behind an `AtomicPtr`, and per-thread buffers behind a thread-local `Cell<*mut _>` (no TLS destructors)         |
| `src/store.rs`              | Config, ingest (windowed `pread` in file order, cold-field detection, rows in 4 MiB chunks), row and field access, cold re-reads                                                                    |
| `src/msgpackr.rs`           | The reader of msgpackr records with `NODE_CODEC`, re-encoding into `val.rs`                                                                                                                         |
| `src/val.rs`                | The store's own value encoding                                                                                                                                                                      |
| `src/ids.rs`                | The id table: UUIDs as 16 bytes, other ids as arena bytes, an open-addressing slot table                                                                                                            |
| `src/plan.rs`               | The plan IR parser                                                                                                                                                                                  |
| `src/index.rs`              | Plan resolution, sort orders, `eq`/`in` postings, reverse link refs and their dependency sets                                                                                                       |
| `src/exec.rs`               | Page execution: variables, resolution, leaf serialization, JSON, dependencies                                                                                                                       |
| `src/date.rs`               | `parseCanonical`, the compiled English `@dateformat` getters, `toISOString`                                                                                                                         |
| `src/json.rs`               | `JSON.stringify` string escaping, `Number#toString`, UTF-16 string order                                                                                                                            |
| `src/sched.rs`              | An experiment (`docs/experiments-wasm-scheduling.md`): the query workers' work queue in a shared memory – who holds which page, claimed with a compare-and-swap; no lock, no allocation in a worker |
| `src/io.rs`                 | `pread`: the `env.goatly_pread` import in WASM, a table of std files natively; stops at a short read (a segment's end)                                                                              |
| `tests/fixtures.rs`         | Parity tests against `tests/fixtures/` (written by JS)                                                                                                                                              |
| `../src/runtime.ts`         | The JS side of the ABI: instantiation on the shared memory, the host (ingest, seal), attaching a worker, `runBatch`                                                                                 |
| `../src/plan.ts`            | The plan IR's types and `projectionOf`                                                                                                                                                              |
| `../scripts/build-wasm.mjs` | The WASM build                                                                                                                                                                                      |

## The ABI

All exports take and return only i32 and f64 values. Pointers are offsets into the shared memory.
Each main-thread call that returns a status returns 0 on success. On 1, `goatly_error()` gives the
message.

| Export                                                           | Thread               | Contract                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `goatly_init(cfgPtr, cfgLen) -> status`                          | main                 | Starts a new store from the config JSON (see below). It drops a store that was built but not sealed.                                                                                                                                                                                                                                                                                                                                     |
| `goatly_set_structures(ptr, len) -> status`                      | main                 | The store's msgpackr shared structures, as JSON (an array of arrays of keys, `[...ds.structures]`).                                                                                                                                                                                                                                                                                                                                      |
| `goatly_ingest_type(typeIndex, addrPtr, count) -> status`        | main                 | Ingests one type. `typeIndex` is the store's type index from `typeIndexes`. `addrPtr` points to `count` little-endian f64 record addresses (`offset × 65536 + typeIndex`) in **list order**, which is the order of the store's `byType` set. Call it once for **every** type of the store, including types without a projection: they get ids only, which `nodeTypeOf` needs for collapsed dependencies. Ordinals follow the call order. |
| `goatly_register_plan(id, irPtr, irLen) -> status`               | main                 | Parses a plan IR (JSON). Status 1 means it was rejected now. `goatly_finish` can still reject it later.                                                                                                                                                                                                                                                                                                                                  |
| `goatly_finish() -> ptr`                                         | main                 | Resolves every plan against the ingested store and builds the indexes the plans use. It returns `[u32 len][stats JSON]`, or 0 on an error.                                                                                                                                                                                                                                                                                               |
| `goatly_seal() -> status`                                        | main                 | Publishes the store to every thread. Nothing writes to it afterwards.                                                                                                                                                                                                                                                                                                                                                                    |
| `goatly_error() -> ptr`                                          | main                 | The last error, as `[u32 len][utf8]`.                                                                                                                                                                                                                                                                                                                                                                                                    |
| `goatly_alloc(len) -> ptr` / `goatly_free(ptr, len)`             | main                 | Blocks of the shared heap (align 16) for each worker's stack and TLS.                                                                                                                                                                                                                                                                                                                                                                    |
| `goatly_scratch(len) -> ptr`                                     | any                  | This thread's input buffer, grown to at least `len` bytes. It is valid until this thread's next `goatly_scratch`.                                                                                                                                                                                                                                                                                                                        |
| `goatly_run_batch(ptr, len) -> ptr`                              | any (after the seal) | Runs a batch (format below). It returns a pointer to this thread's output buffer, which is valid until this thread's next call.                                                                                                                                                                                                                                                                                                          |
| `goatly_thread_bytes() -> f64`                                   | any                  | This thread's private buffer bytes (input, output, messages); 0 before its first batch. A worker reports these as its WASM bytes. It never allocates (it is called outside the call gate).                                                                                                                                                                                                                                               |
| `goatly_thread_trim(max)` / `goatly_thread_release()`            | any                  | Shrinks or frees this thread's buffers.                                                                                                                                                                                                                                                                                                                                                                                                  |
| `goatly_thread_slot() -> ptr` / `goatly_release_thread_at(slot)` | any / main           | The address of this thread's buffer slot in its TLS block (minus `__tls_base`: the slot's offset in every block), and freeing the buffers of a thread that is gone (its TLS block plus that offset): a worker that exited or was terminated without `goatly_thread_release`. Only for a thread that is not in a call and makes none any more.                                                                                            |
| `goatly_bytes_in_use() -> f64`                                   | any                  | The allocator's live bytes.                                                                                                                                                                                                                                                                                                                                                                                                              |

The module also exports `__stack_pointer`, `__wasm_init_tls`, `__tls_base`, `__tls_size`,
`__tls_align` and `__heap_base`. A worker must set `__stack_pointer` to its own stack and call
`__wasm_init_tls(block)` before any other call.

Imports:

- `env.memory`: shared, with at most 65536 pages.
- `env.goatly_pread(ptr: i32, len: i32, pos: f64) -> i32`: reads up to `len` bytes at the virtual
  offset `pos` (a record address / 65536): the bytes read, 0 when no file holds `pos`, or -1. The
  host maps `pos` to the segment file that holds it (each holding `[base, base + length)` at
  `pos - base`), reads fully up to `len`
  but never past that file's end: a read is short exactly there. The crate does not continue after
  a short read (`io::pread`), so a read-ahead window never spans two files; records never cross
  one. `../src/runtime.ts` (`makePread`) does it with one read-only fd per file, opened by the host
  and shared by every thread.
- The `wasi_snapshot_preview1` functions `fd_write`, `clock_time_get`, `random_get`, `environ_get`,
  `environ_sizes_get`, `proc_exit` and `sched_yield`. `../src/runtime.ts` has a stub for all of them.

### Config (`goatly_init`)

```json
{
  "types": [
    { "name": "Post", "index": 0, "fields": ["title", "date", "tags", "author"] },
    { "name": "SitePage", "index": 4, "fields": null }
  ],
  "coldMinBytes": 512,
  "coldSample": 1024,
  "windowBytes": 8388608
}
```

- `fields` is the projection: every field any plan reads of that type. `projectionOf(irs)` in
  `../src/plan.ts` computes it.
- `"id"` is ignored if listed, because ids come from the record header.
- `null` means ids only.
- The three numbers are optional. The values shown are the defaults.

### Batches (`goatly_run_batch`)

Input, little-endian:

```
u32 count, then per page: u32 planId | u32 varsLen | vars JSON (UTF-8)
```

`vars` holds the plan's declared variables, taken from `{...page, ...page.context}`. Leave out
`undefined` values.

Output:

```
u32 count, then per page: u8 status (0 OK, 1 FALLBACK) | u8 reason | u16 0 | u32 dataLen | u32 nLen | u32 cLen | data | n | c
```

- `data` is exactly the bytes `JSON.stringify` writes for the GraphQL `data` object. The page's
  `resultJson` is `{"data":<data>,"pageContext":<JSON.stringify(context)>}`, or `{"data":<data>}`
  when the context is `undefined`.
- `n` and `c` are `serializeDependencies(deps, nodeTypeOf)` joined with `\n`. They are already
  sorted and collapsed (more than 200 node ids become their types). An empty list has length 0.
- A FALLBACK page has empty payloads. Run it in JS.

The reason codes (`REASONS` in `../src/runtime.ts`) are used only for stats: 1 not sealed, 2 unknown or
rejected plan, 3 variable coercion, 4 null in a non-null position, 5 list or object shape, 6 leaf
serialization, 7 date, 8 link value, 9 filter value, 10 skip or limit, 11 findOne id, 12 cold read,
13 unrenderable value, 14 malformed input.

## The plan IR

The plan is lowered in JS after field collection, so selections are in response order with
fragments merged. Response keys are aliases.

```
Plan   = { vars: [{ name, type, default? }], root: Sel }       // type: "String!", "[String!]", "Int", "ID", "Float", "Boolean", "Date", lists of them
Sel    = [ [responseKey, Op], ... ]
Op     = { k: "typename", name }                               // anywhere: __typename of the concrete type
       | { k: "leaf",   field, scalar, shape }                 // scalar: String | Int | Float | Boolean | ID | Date
       | { k: "date",   field, program, shape }                // @dateformat(formatString: literal), English
       | { k: "object", field, sel, shape }                    // a nested (inline) object, or a list of them
       | { k: "link",   field, target, sel, shape }            // @link(by: "id"); target: the node type name
       | { k: "findOne", type, id: Arg, sel, nonNull }         // root only: post(id: {eq: X})
       | { k: "findMany", type, connType?, filter: Filter | null, sort: [{ path: [field], desc }],
           skip: Arg | null, limit: Arg | null,
           sel: [[key, "totalCount" | "typename" | { typename: name } | { nodes: Sel }]] }   // root only
shape  = { nonNull: bool, list: [] | [itemNonNull: bool] }     // list depth 0 or 1
Arg    = { lit: json } | { var: name } | { list: [Arg, ...] }
Filter = { path: [field], op: "eq" | "in", value: Arg }        // an own scalar or list-of-scalar field ("id" works too)
       | { link: field, list: false, target, op: "eq", value: Arg }   // author: {id: {eq: $id}}
       | { link: field, list: true,  target, op: "eq", value: Arg }   // categories: {elemMatch: {id: {eq: $id}}}
program = [ "literal" | { t: "MMMM" }, ... ]                  // compileFormatTokens(format)
```

Notes:

- A field named `id` on a node reads the id table. On a nested object it is an ordinary key.
- Sort fields must be own fields of the type: scalars, Dates, or lists, where JS uses the first
  element. Normalize the sort with `normalizeSort` when lowering.
- The sort is a list of fields, so more than one sort field works.
- `"typename"` in a connection selection needs `connType`. The form `{ typename: "PostConnection" }`
  needs nothing else.
- Supported date tokens are the getters of `CORE_FIELDS`/`ADVANCED_FIELDS`: `YYYY YY M MM MMM MMMM
  D DD Do d dd ddd dddd H HH h hh k kk m mm s ss SSS a A Z ZZ Q w ww wo W WW gggg GGGG X x`. An
  unknown token rejects the plan. `Z`/`ZZ` may also come as literals.

## What it supports, and what makes it fall back

A plan is **rejected** (it runs in JS for every page) when:

- the IR has an unknown op, scalar, variable type or date token;
- a list is nested more than one level deep;
- a root field appears below the root;
- a type is not ingested or has no projection;
- a field is not projected;
- a field holds an unrenderable value anywhere in the type (see below);
- a record of the type failed to decode;
- a filter or sort is on a cold field;
- a sort field is _mixed_: its non-nil values are not all numbers or all strings, or there is an
  empty array, an array whose first element is null or a Date, or an object (JS falls back to the
  non-transitive `compareAscending` there);
- a link-filter field holds anything but id strings (or a list of them), or null.

A page **falls back** (it runs in JS) when:

- a variable can't be coerced, or a non-null variable is missing;
- a variable used in a filter is missing;
- a filter value is null, an object, or a list inside `in`;
- `skip` or `limit` is null, negative or not an integer;
- a `findOne` id is not a string;
- there is a null in a non-null position;
- a list position holds a non-list, or a single position holds a list or a non-object;
- a leaf can't be serialized the way `execute.ts` and the built-in scalars do it;
- an `@dateformat` input is not `parseCanonical`'s grammar or a Date, or is outside years
  1000-9999. JS then uses dayjs, or "Invalid Date";
- a link value is not an id string;
- a cold re-read fails.

Values, as msgpackr decodes them with `NODE_CODEC`:

- **Supported:** records (shared structures with one-byte and two-byte ids, inline definitions
  `d4 72`/`d5 72`), every int width, f32 and f64, -0, NaN, nil, bools, strings, arrays,
  `undefined`, Dates in their 4/8/12-byte forms, and non-cyclic structured-clone references (one
  object twice in a node).
- **Unrenderable:** msgpack maps (`Map` objects: NODE_CODEC does not set `mapsAsObjects`), Sets,
  Errors, RegExps, typed arrays and Buffers (bin), BigInts (64-bit ints too), cyclic references,
  invalid Dates and `0xc1`.
- **Decode errors:** bundled strings `0x62`, and unknown extensions.
- Object keys follow JS order: array-index keys first and ascending, and a repeated key keeps its
  first position and its last value. `__proto__` becomes `__proto_`.

Semantics that are reproduced exactly (each is covered by the parity tests):

- `findOne`: the id `eq` lookup, the type check (another type gives null plus a connection
  dependency), and a node dependency only when found.
- `findMany`: a connection on the type. Candidates come from the sort order, or from list order
  when there is no sort. `eq`/`in` use `===` keys: strings, numbers with -0 = 0, and booleans
  separately, with a list field contributing each distinct element once. Link filters match nodes
  whose link resolves to an existing node of the target type. They add every non-empty id the link
  field reads across the type, missing ids included (the views' dependencies). `totalCount` and
  `skip`/`limit` follow `paginateIds`. Result nodes are not node dependencies.
- Sorting: `keyCompare` semantics. Nil sorts last for ASC and first for DESC, strings compare by
  UTF-16 code units, and the sort is stable on list order.
- Links:
  - null, `undefined` and `""` give null with no dependency;
  - every other id is a node dependency, even when it is missing;
  - a missing node or one of the wrong type gives null for a single link;
  - in a list, those items are dropped.
- Leaves follow `execute.ts` `serializer` and the built-in scalars. String accepts strings,
  booleans and finite numbers. Int accepts integers in int32 range and booleans. Float accepts
  finite numbers and booleans. Boolean accepts booleans. ID accepts strings and integers. Date
  accepts strings, Dates (`toISOString`, years 0-9999) and finite numbers.
- JSON: `JSON.stringify`'s escaping and `Number#toString`.
- Dependencies: `serializeDependencies` with `nodeTypeOf`, over every persisted node (types without
  a projection included).

Not implemented, or left out on purpose:

- interfaces and unions;
- `edges`, `pageInfo`, `distinct`, `group`, `max`/`min`/`sum`;
- filters other than `eq`/`in`/link `id.eq`;
- more than one predicate in a filter;
- nested filter paths;
- sorting by linked or resolved fields;
- `fromNow`/`difference`/locales;
- `JSON` and custom scalars;
- node values nested deeper than 1000 levels (`msgpackr::MAX_DEPTH`): a decode error, since a
  thread's stack in the shared memory has no guard page;
- incremental updates of the store: it is rebuilt every build;
- persisting the image;
- freeing an old sealed store: one is kept per `goatly_seal`. goatly creates a new memory (a new
  host) for each store it builds, so a store goes away with its memory.

## Memory

- Row arenas grow in 4 MiB chunks. There is no reallocation, so the peak is the final size.
- WASM memory never shrinks. Measured stats include `bytes.rows`, `bytes.ids`, `bytes.index`,
  `bytes.inUse` and `bytes.committed`.
- Each worker's private bytes are its input and output buffers, read with `goatly_thread_bytes`.
  Shared bytes are counted once, by the main thread. After each batch, buffers that grew past 8 MiB
  are trimmed to it. A worker frees them with `goatly_thread_release` before it is shut down, and the
  main thread frees those of a worker that is gone (`goatly_release_thread_at`) with its stack and TLS
  block. Calls that can take the allocator's lock run inside a worker's call gate (goatly's
  `wasm-data/host.ts`); `goatly_thread_bytes` runs outside it and never allocates.
