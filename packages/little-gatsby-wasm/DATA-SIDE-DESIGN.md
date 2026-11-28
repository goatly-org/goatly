# Design: a Rust/WASM data side for the query workers (prototype)

Status: design for the prototype. This document is the spec. Paths are relative to
`packages/little-gatsby/src/node/` unless they start with `crates/`, `packages/` or `examples/`.

## 0. Goal and decision summary

The goal is to move all of a query worker's data work into WASM: reading nodes, filtering,
sorting, resolving links, formatting dates and writing the result JSON. Each page makes
**one crossing** (batched), and node data lives in **one shared `WebAssembly.Memory`** that the
main thread builds and seals once per build. Every worker attaches to that memory read-only.

The aim is memory first, with speed no worse than today. React SSR, file I/O, lifecycle APIs,
graphql-js for createPages, static queries and Vite stay in JS. Anything the WASM side does not
support falls back to the existing JS path. The decision is made per query text when a plan is
registered, or per page when the page's variables or data are not covered.

| Decision    | Choice                                                                                                                                                                                                                                                                                                                                                         |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Boundary    | `lgd_run_batch(in)`. Each page sends a plan id and its declared variables as JSON. Each page gets back a status, the `data` JSON bytes, and the final `n`/`c` dependency lists (already collapsed and sorted).                                                                                                                                                 |
| Plan        | Lowered **in JS on the main thread**, from the validated DocumentNode and the schema, into a small JSON IR after field collection. Registered once per query text. Unsupported features are rejected at lowering time.                                                                                                                                         |
| Store       | The **main thread ingests the persisted logfile in Rust** (host pread plus a msgpackr-record decoder). It keeps only the fields that registered plans read, and leaves large strings (`body`) on disk to be read again per page with pread. Indexes are built for the registered plans only. The store is sealed in one shared memory (wasm32-wasip1-threads). |
| Incremental | The image is rebuilt every build, and only if the build has at least `LITTLE_GATSBY_WASM_DATA_MIN` (default 2000) dirty WASM-eligible pages. Otherwise the build uses the JS path.                                                                                                                                                                             |
| Flag        | `LITTLE_GATSBY_WASM_DATA=1` turns the WASM side on. `=verify` runs both paths and compares them. Unset means off (the default).                                                                                                                                                                                                                                |

## 1. Boundary: one crossing per page (batched)

### 1.1 Worker to WASM

`query-worker.ts` `handle()` splits a `query` message's items into two groups:

- WASM-eligible: `planIds[index] >= 0`, no `resultHash`, and `deferrals.skip(index)` is false.
- The rest.

The eligible pages run in synchronous batches of at most 64 pages, or at most 8 MiB of output
(the same bounds as `RENDER_CHUNK`/`RENDER_CHUNK_CHARS`). Pages that come back with status
FALLBACK, and all other pages, go through the existing concurrent `runQuery` path unchanged.

Input buffer: the worker writes it into its per-thread scratch with `lgd_scratch(len) -> ptr`.
It holds a little-endian u32 page count, then for each page:

```
u32 planId | u32 varsLen | vars JSON (UTF-8)
```

`vars` contains only the plan's declared variable names, taken from `{...page, ...page.context}`.
The worker gets `planVars[index]: string[]` from workerData and serializes `vars` with
`JSON.stringify`. A variable whose value is `undefined` is left out.

### 1.2 WASM to worker

`lgd_run_batch(ptr, len) -> outPtr` returns a pointer into the per-thread output arena. The
output holds a u32 page count, then for each page:

```
u8 status (0 = OK, 1 = FALLBACK) | u8 reason | u16 pad
u32 dataLen | u32 nLen | u32 cLen | data | n | c
```

- `data` is the exact JSON of the GraphQL `data` object.
- `n` holds node ids joined with `\n`, sorted and collapsed (see section 4.5).
- `c` holds connection type names joined with `\n`, sorted.

A page whose `n` or `c` is empty has length 0 for that list. A FALLBACK page has empty payloads,
and `reason` is a small enum used only for stats.

The JS side, for an OK page, builds the result like this:

```ts
const resultJson =
  page.context === undefined
    ? `{"data":${data}}`
    : `{"data":${data},"pageContext":${JSON.stringify(page.context)}}`
```

This is byte-identical to `JSON.stringify({data, pageContext})`. After that, `hashString`, the
`QueryRecord` `[path, hash, n, c]` and the `RenderTask` are built exactly as in `runQuery`.

Decoding:

- Use one `TextDecoder("utf-8")` on a view of `memory.buffer`.
- If `decode` throws on a SharedArrayBuffer view, fall back to copying into a reusable non-shared
  `Uint8Array` first.
- Re-create the view whenever `memory.buffer.byteLength` changed. Another thread's growth
  detaches nothing on a shared buffer, but the length grows.

WASM never produces GraphQL errors. Any condition that the JS path would turn into an error or a
graphql-js fallback becomes FALLBACK, so the JS path produces exactly the same message.

### 1.3 Exports and imports (`crates/lg-data`)

Exports:

| Export                                              | Called by   |
| --------------------------------------------------- | ----------- |
| `lgd_init(cfgPtr, cfgLen)`                          | main thread |
| `lgd_register_plan(id, irPtr, irLen) -> u32 status` | main thread |
| `lgd_ingest_type(typeIdx, addrPtr, count)`          | main thread |
| `lgd_set_structures(ptr, len)`                      | main thread |
| `lgd_finish() -> statsPtr`                          | main thread |
| `lgd_seal()`                                        | main thread |
| `lgd_scratch(len) -> ptr`                           | each worker |
| `lgd_run_batch(ptr, len) -> ptr`                    | each worker |

The spike exports from lg-runtime are kept as well: `__wasm_init_tls`, `__stack_pointer` and the
`__tls_*` symbols.

Imports:

- `env.lg_pread(ptr: i32, len: i32, pos: f64) -> i32`, implemented as
  `fs.readSync(fd, new Uint8Array(memory.buffer, ptr, len), 0, len, pos)` on one read-only fd of
  the data file. The main thread opens it, and it is valid in every worker because fds are
  process-wide.
- The six WASI stubs from `runtime.mjs`.

## 2. Plans: lowered in JS, registered once

The #105 plan holds graphql-js objects and closures, so it cannot be shipped to Rust.
**`wasm-data/lower.ts` `lowerQuery(schema, document): {ir, vars} | {unsupported: reason}`**
lowers the query instead, on the main thread, for every entry of `queryTexts`. It uses
`documentCache` from `query/graphql-runner.ts` for the parsed and validated document. Field
collection reuses `execute.ts`'s `collect`/`fieldPlans` logic (export it), so key order and
fragment merging are identical by construction.

### 2.1 Resolver kinds

Add `schema/resolver-kinds.ts`, which exports
`resolverKind: WeakMap<Function, ResolverKind>`. Each resolver is tagged where it is created:

| Kind                         | Tagged in                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------- |
| `{k:"findOne", type}`        | `schema/resolvers.ts` `findOneResolver`. Tag the resolver and its sync variant. |
| `{k:"findMany", type}`       | `findManyPaginatedResolver`                                                     |
| `{k:"link", by:"id", from?}` | `schema/extensions.ts` `linkResolver`                                           |
| `{k:"date", args}`           | `dateResolver`                                                                  |
| passthrough                  | an existing `__lgPassthrough` marker                                            |

A field whose `def.resolve` is undefined or the default field resolver reads its own property. A
field with any other resolver, including one wrapped by `createResolvers`, makes the whole query
unsupported.

### 2.2 IR (JSON, after collection)

```
Plan    = { vars: [{name, type}], root: Sel }       // type: graphql type string, e.g. "ID!", "[String]", "Int"
Sel     = [ [responseKey, Op], ... ]                // already collected: selection order, fragments merged
Op      =
  {k:"typename", name}                              // __typename (concrete type name)
| {k:"leaf", field, scalar, shape}                  // scalar: String|Int|Float|Boolean|ID|Date
| {k:"date", field, program, shape}                 // @dateformat with a literal formatString
| {k:"object", field, sel, shape}                   // inline object type (images, seo, avatar)
| {k:"link", field, target, sel, shape}             // @link(by:"id"), single or list
| {k:"findOne", type, id: Arg, sel, nonNull}
| {k:"findMany", type, filter: Filter|null, sort: [{path:[f], desc:bool}],
     skip: Arg|null, limit: Arg|null, sel: [[key, "totalCount"|"typename"|{nodes: Sel}]]}
shape   = {nonNull:bool, list: [itemNonNull:bool, ...]}   // list depth 0 or 1 in the prototype
Arg     = {lit: json} | {var: name} | {list: [Arg...]}
Filter  = {path:[field], op:"eq"|"in", value: Arg}                 // own scalar / list-of-scalar field
        | {link: field, list: false, op:"eq", value: Arg}          // author: {id: {eq: $id}}
        | {link: field, list: true,  op:"eq", value: Arg}          // categories: {elemMatch: {id: {eq: $id}}}
program = [ "literal" | {t: "MMMM"} , ... ]
```

`program` comes from a new export in `schema/date.ts`, `compileFormatTokens(format)`. It runs
`compileFormat` but records token names instead of getters. If it returns `null`, the format is
not supported.

### 2.3 Supported (everything else is rejected at lowering)

**Operation and fields**

- One query operation.
- Fragments (named or inline) only on the field's concrete object type.
- `@skip`/`@include` with literal arguments only. Collection resolves them.
- Aliases are supported.
- `__typename` is supported.
- Not supported: `__schema`/`__type`, interface and union types, and lists nested more than one
  level.

**Root fields**

- `findOne` with exactly the argument `id: {eq: X}`.
- `findMany` with the arguments `filter`, `sort`, `skip` and `limit`.
- `findMany` may select only `totalCount`, `nodes` and `__typename`. Selecting `edges`,
  `pageInfo`, `distinct`, `group`, `max`/`min`/`sum` or `field` is not supported.

**Filters**

- At most one predicate, after flattening the filter object.
- `eq`/`in` on an own scalar field or a list-of-scalar field.
- `id.eq` through a single `@link`.
- `elemMatch: {id: {eq}}` through a list `@link`.
- Anything else falls back. That includes `ne`, `nin`, `regex`, `glob`, `gt`/`lt`, several
  predicates, and filters on nested object paths.

**Sort**

- Own scalar fields, including Date passthrough fields. Several sort fields are allowed.
- Sorting by a linked or resolved field is not supported.
- The sort spec is normalized with `normalizeSort` at lowering. A sort given by a variable is
  not supported.

**Leaves**

- The built-in scalars and `Date`.
- `JSON` and custom scalars are not supported.

**`@dateformat`**

- Only `formatString` as a literal, with English or no `locale`, and a non-null `program`.
- `fromNow`, `difference`, a format given by a variable, and the `z`/`zzz` tokens are not
  supported.
- Supported tokens: `YYYY YY M MM MMM MMMM D DD Do d dd ddd dddd H HH h hh k kk m mm s ss SSS A a Z ZZ X x Q Qo W WW w ww E`.
  Implement exactly the getters in `CORE_FIELDS`/`ADVANCED_FIELDS`. If a token in the program
  has no Rust getter, the plan is unsupported.

**`@link`**

- `by: "id"`, no `from`, a target that is an object node type.

**Types**

- A plan that touches `SitePage` is unsupported. That keeps the `deferrals` logic out of WASM.

### 2.4 Registration

The main thread calls `lgd_register_plan(index, ir)` for every lowered query. Rust may still
reject a plan, for example when a field it reads turned out to be unrenderable during ingest
(section 3.3), or when a sort is mixed-type (section 3.4). `planIds[index]` is the index, or -1
when the plan is rejected. Reasons are logged once per template, under `--verbose`, as
`wasm-data: <component>: <reason>`.

For the benchmark-api site, all five templates must register: post, list, tag, author and
category. The layout static query runs on the main thread and is out of scope.

## 3. Store: one sealed shared memory built by the main thread

### 3.1 Why this option

The options were judged by memory:

| Option                                                  | Memory                                                     | Verdict    |
| ------------------------------------------------------- | ---------------------------------------------------------- | ---------- |
| Whole data file in WASM                                 | about 0.9 GB at 400k, 77% of it `body`, which is read once | Rejected   |
| JS-decoded nodes handed to WASM                         | Keeps today's decode garbage and the per-crossing cost     | Rejected   |
| Rust ingest of a projection, large strings left on disk | About 150-250 MB, counted once in PSS for all workers      | **Chosen** |

The chosen option fits easily under 4 GiB (65,536 pages). It scales to several million posts.

### 3.2 Build sequence (main thread, `build/index.ts`)

1. After `commitCacheRun(() => ds.persist!())` (around :494) and the query-text dedupe
   (:500-546), the main thread decides whether to use WASM. It uses it when the flag is set,
   layout is `"single"` (a partitioned layout is unsupported and gets a warning), the wasm file
   exists, and there are at least `MIN` dirty items whose plan lowers.
2. Create the memory: `new WebAssembly.Memory({initial: 512, maximum: 65536, shared: true})`.
   Compile the module and instantiate it on the main thread.
3. Lower all plans. Compute the **projection**: per type, the set of fields any plan reads, plus
   the fields used by filters, sorts and link targets. Pass it to `lgd_init` together with the
   type names, the type indexes and the fd.
4. `lgd_set_structures(msgpack(index.structures))`.
5. For each type in the projection, in the order of `byType`'s Set for that type (that is the
   JS "list order" that stable sorts use for ties), call `lgd_ingest_type(typeIdx, Float64Array of addresses)`.
   - Rust sorts the record addresses by file offset (`address / 65536`, f64).
   - It reads the data file in 8 MiB windows with `lg_pread` into one reusable buffer.
   - It decodes each record header and msgpackr body.
   - It appends a row in list order.
   - Peak transient memory is the 8 MiB window plus growth vectors.
6. `lgd_register_plan` for each plan. Then `lgd_finish()`, which builds the indexes (section
   3.4), marks rejected plans and returns stats: bytes, timings and reasons.
7. `lgd_seal()` publishes the root pointer through an `AtomicPtr` (lg-runtime
   `snapshot.rs` pattern). After that nothing writes to the store.
8. Spawn the workers with workerData
   `{wasmData: {module, memory, planIds, planVars, dataPath}}`. Both `WebAssembly.Module` and a
   shared `Memory` can be structured-cloned. Steps 2-7 run while the workers bootstrap: spawn
   the pool first, then await the ingest before the pool dispatches its first `query` message.
9. When the page phase ends, close the fd and drop all references. The memory is released with
   the last isolate holding it.

### 3.3 Data layout in Rust

**Types.** For each type: a name, `fields: Vec<String>` (the projected fields, in a fixed
order), per-field flags (`cold`, `unrenderable`), `rows: Vec<u32>` (row offsets in the arena, in
list order), and the record `(off: u64, len: u32)` per ordinal for cold reads.

**Ordinal.** A node's ordinal is its global index. The type and the position within the type are
derived from it.

**Ids.**

- Ids are stored once in an id table copied from lg-node-index.
- An id that parses as a UUID is stored as 16 binary bytes. Any other id goes into an arena
  string.
- An open-addressing slot table maps id to ordinal.
- Ids appear in the output as JSON strings re-rendered from the table.

**Rows.**

- A row is a msgpack array of the projected field values, in the type's field order.
- Values are re-encoded into **plain msgpack**:
  - Nested records become maps with string keys, in structure key order. That order is the
    object's own key order, which equals JSON order.
  - `undefined` and a missing key are both `d4 00 00`.
  - A Date stays as ext `0xff` (timestamp96 normalized).
  - A cold field is the marker `d4 01 00`.
- Strings are UTF-8 msgpack str bytes, emitted at query time with JSON escaping. A row is read
  by walking the array; posts have at most about 14 projected fields.

**Cold fields.**

- A field is cold for its type if the mean encoded size of its string values over the type's
  first 1024 records is at least 512 B. `body` is cold.
- A cold value is not stored. At query time Rust reads the record again with
  `lg_pread(scratch, len, off)` (about 2.3 KB, one syscall from the page cache), decodes it to
  that field, and emits it.

**Decoder** (`msgpackr.rs`). It must handle exactly the format described in the node-store
report, section 3:

- 1-byte and 2-byte record refs against the shared structure table, plus inline record
  definitions (`d4 72`/`d5 72`), scoped to one record.
- Positive fixint is `00`-`3f` only.
- fixstr, str8, str16, str32; nil, bool; the int widths; `cb` f64; `d4 00 00` undefined; Date
  ext `ff` in all four forms.
- Map with string keys.
- `__proto__` keys become `__proto_`.

**Unrenderable values.** These mark their `(type, field)` unrenderable, and a plan that reads
such a field is rejected:

- ext `65` (Error), `78` (RegExp), `74` (typed arrays), `42` and 64-bit ints (BigInt), `73`
  (Set), bin;
- structured-clone references `69`/`70`;
- maps with non-string keys;
- an invalid Date.

A decode error marks the whole type unrenderable.

### 3.4 Indexes (built in `lgd_finish`, only for what registered plans use)

**Sort orders.**

- For each distinct `(type, sort spec)`: `order: Vec<u32>` (positions in sorted order) and
  `rank: Vec<u32>`.
- Keys use `keyCompare` semantics: nil (null, undefined, NaN) sorts last for ASC and first for
  DESC (that is `compareAscending * dir`). A Date becomes its time, an array uses its first
  element, a boolean becomes 0/1.
- Strings compare by **UTF-16 code units**, not by bytes.
- The sort is stable on list order.
- If a sort field's non-nil values are not all numbers or all strings, JS falls back to the
  non-transitive `compareAscending`. The spec is then marked mixed, and plans using it are
  rejected.
- Size: 3 MB per spec at 381k.

**Value postings for `eq`/`in`.**

- For each `(type, field, sort spec of the plan)`: a map from a typed scalar key to positions,
  stored **already in that sort's order**.
- The key is either a string or a number. Number keys use the f64 bit pattern, with -0
  normalized to 0. Booleans are keys of their own.
- A list field contributes each distinct element once, because a node with duplicate tags must
  match once.
- A value of a type the key space does not cover (an object, null) is skipped for postings.
  `eq: null` and `in` containing null are not covered: the page falls back.

**Reverse link refs.** For `author.id.eq` and `categories.elemMatch.id.eq`:

- A map from the linked id string to the positions of the source type, in sort order. It only
  includes targets that exist and whose type equals the link target type, which matches
  `materialize` followed by the type check.
- The index also stores `materializedIds`, the sorted unique set of every non-null linked id
  string read across all source nodes, whether or not it exists. These are the JS `listDeps`.
  It is stored in collapsed form, because it is almost always above 200: the target types of
  the existing ids, plus the list of missing ids.

**Unsorted `findMany`.** With no sort, the order is list order, and postings are stored in list
order.

## 4. Execution semantics and exact parity

### 4.1 Variables

Rust parses `vars` with `serde_json`. Values are coerced against the declared type, the way
GraphQL does it:

- `ID`: a string, or an integer number, which is rendered as JS `String(n)`.
- `String`: a string.
- `Int`: an integral f64 in the i32 range.
- A missing nullable variable uses its literal default from the IR, or null.

Any other value, or a missing non-null variable, gives FALLBACK. An `Arg` of the form
`{list:[...]}` builds a list. A scalar variable used where a list is expected is wrapped, which
covers `in: [$tag]` and `in: $tag` alike.

### 4.2 Resolution

**`findOne`**

- An id that is null gives FALLBACK.
- Look the id up.
- Found, with the type equal to the plan type: execute `sel` and add a node dependency.
- Otherwise: `null`, and add a connection to the type. If `nonNull` is set, the page falls back.
- Match the type check in `runIdQuery`: the parity tests decide this. A node of another type
  gives `null` plus the connection.

**`findMany`**

- Always adds a connection to the type.
- Candidates:
  - no filter: `order` (or list order);
  - `eq`/`in`: the union of the postings of each value, merged by rank, with duplicates removed;
  - a link filter: the reverse-ref positions, plus the index's `materializedIds` dependencies.
- `totalCount` is the number of candidates.
- `nodes` is `candidates[skip .. skip+limit]`. A missing skip is 0 and a missing limit means
  everything. A negative or null value of either gives FALLBACK.
- Result nodes are **not** node dependencies, which matches `paginateIds`.

**Own field (`leaf`/`object`/`date`)**

- Read the row value. Missing or undefined becomes `null`.

**`link`**

- A null or undefined value gives `null` with no dependency.
- A single value: `addNode(id)` always. The result is `null` if the id is missing or the node is
  of the wrong type; otherwise execute `sel`.
- A list: `addNode` for every element id. Missing nodes and wrong-type nodes are dropped from
  the output array.
- A non-string id, or a list item that is not a string, gives FALLBACK.

**Non-null**

- A null in a non-null position anywhere gives FALLBACK. That covers the `post.tags: [String!]!`
  list and its items. The JS executor also falls back to graphql-js in this case, and graphql-js
  produces an error.

**Lists**

- A list position holding a non-array value: graphql-js wraps it, so FALLBACK.
- An object position holding a non-map value gives FALLBACK.

### 4.3 Leaf serialization (must equal `execute.ts` `serializer`)

| Scalar  | Accepted values and output                                                                                                 | Anything else |
| ------- | -------------------------------------------------------------------------------------------------------------------------- | ------------- |
| String  | strings as they are; booleans as `"true"`/`"false"`; finite numbers as JS `String(n)`                                      | FALLBACK      |
| Int     | integral numbers in [-2^31, 2^31-1], written bare; booleans as 1/0                                                         | FALLBACK      |
| Float   | finite numbers in JS `Number#toString` form (from `lg-columns` `js.rs`); booleans as 1/0                                   | FALLBACK      |
| Boolean | booleans                                                                                                                   | FALLBACK      |
| ID      | strings; integral numbers as `String(n)`                                                                                   | FALLBACK      |
| Date    | strings as they are; a Date ext as `toISOString()` (`YYYY-MM-DDTHH:mm:ss.sssZ`, years 0-9999 only); numbers as `String(n)` | FALLBACK      |

### 4.4 JSON emission

Objects are emitted in IR key order (collection order), with alias keys. Response keys are
escaped exactly like the values.

String escaping is byte-exact with `JSON.stringify`:

- `"` becomes `\"` and `\` becomes `\\`.
- `\b \f \n \r \t`.
- Other characters below 0x20 become `\u00xx` with lowercase hex.
- Everything else is copied raw. That includes `/`, U+2028 and U+2029, and all non-ASCII
  characters. Stored strings are valid UTF-8, because msgpackr already turned lone surrogates
  into U+FFFD.

Numbers use the JS `Number#toString` algorithm. NaN and Infinity cannot reach JSON, because the
leaves already fall back on them.

**`@dateformat`**

- Parse with `parseCanonical`'s grammar only:
  `YYYY-MM-DD[THH:mm[:ss[.SSS]]][Z]`, plus a Date ext.
- Any other string gives FALLBACK, because the JS path tries its ISO list and dayjs.
- A time outside [MIN_TIME, MAX_TIME), that is years 1000-9999, gives FALLBACK.
- Run the program with the same integer civil-date arithmetic as `runFormat`, using the English
  `MONTHS`/`WEEKDAYS` tables.
- A list value is formatted element by element. Null gives null.
- A Date passthrough field without format arguments goes through the Date leaf.

### 4.5 Dependencies

Each call keeps two sets:

- `nodes`: id strings, held as ordinals plus missing id strings;
- `conns`: type ids.

At the end:

- If `|nodes| <= 200`: `n` is the ids sorted by UTF-16 code units, and `c` is the type names
  sorted.
- Otherwise: every existing id adds its type to `conns`, `n` is the missing ids sorted, and `c`
  is sorted.

That equals `serializeDependencies` with `nodeTypeOf`. The image holds exactly the persisted
nodes the worker would load, and SitePage plans never reach WASM. The `materializedIds` of a
link filter are added to `nodes`. When the set passes 200, the pre-collapsed form of
`materializedIds` is merged directly.

## 5. Incremental builds

- The image is **rebuilt every build** from the persisted store. There are no update paths in
  the prototype.
- A warm build with zero dirty pages and a post-edit build with a handful of dirty pages stay
  under `LITTLE_GATSBY_WASM_DATA_MIN` (default 2000). They use the JS path and never pay for
  ingest.
- A template edit or a large data change crosses the threshold and pays for ingest. That should
  be about 1-3 s at 400k: a 875 MB sequential pread from the page cache, plus decoding 381k
  records while skipping body by length. Most of it overlaps worker bootstrap.
- `QueryRecord`s are unchanged, so `recordQuery` and classification are untouched.
- Measure ingest time per build. If it exceeds 3 s at 400k, the follow-up is to persist the
  image next to the logfile, keyed by snapshot id plus projection hash. That is not part of the
  prototype.

## 6. Integration points (`packages/little-gatsby`)

**New directory `src/node/wasm-data/`**

- `lower.ts`: `lowerQuery`, the IR and its types.
- `host.ts`: `prepareWasmData(ds, schema, queryTexts, components, dirtyCount)` returns
  `WasmData | undefined`. It creates the memory, instantiates the module, runs ingest, registers
  plans, finishes, seals and logs stats.
- `worker.ts`: `attachWasmData(wd)` and `runWasmBatch(pages) -> Array<{status, data, n, c}>`.
- `runtime.ts`: the minimal pieces of `packages/little-gatsby-wasm/src/runtime.mjs` in TS:
  `wasiStub`, per-thread stack/TLS allocation and attach (`__stack_pointer`,
  `__wasm_init_tls`), and `lg_pread`.

**The wasm file**

- Loaded from `process.env.LITTLE_GATSBY_WASM_DATA_FILE`, or by default from
  `new URL("../../../../little-gatsby-wasm/dist/lg-data.wasm", import.meta.url)`, resolved from
  `dist/node/wasm-data/`. little-gatsby cannot depend on little-gatsby-wasm, because the
  dependency already goes the other way.
- If the file is missing, log one warning and turn the flag off.

**`schema/resolver-kinds.ts`**: new. Tag resolvers in `schema/resolvers.ts`
(`findOneResolver`, `findManyPaginatedResolver`) and `schema/extensions.ts` (`linkResolver`,
`dateResolver`).

**`schema/date.ts`**: export `compileFormatTokens`. **`query/execute.ts`**: export the
collection helpers.

**`build/index.ts`**: call `prepareWasmData` after persist and the query-text dedupe. Gate the
pool's first dispatch on it, and add `wasmData` to the worker options. Close it at the end of
the page phase.

**`build/query-workers.ts`**

- Pass `wasmData` in workerData.
- Memory governor (`build/memory-governor.ts`):
  - The main thread reserves the shared memory's committed bytes once
    (`memory.buffer.byteLength` after seal; it does not grow afterwards except for scratch).
    They come off the budget the governor distributes, through `reserve(bytes)`.
  - Add the WASM slot from `runtime-memory.mjs`: `WorkerControl.WASM = 4`,
    `CONTROL_SLOTS = 5`.
  - Each worker stores its private WASM bytes (per-thread scratch and output arenas) next to
    HEAP, and the governor counts `HEAP + WASM` per worker.
  - Shared bytes are never counted by attached workers.

**`build/query-worker.ts`**

- In setup: `attachWasmData` when `workerData.wasmData` is set.
- In `handle()`: run the batch described in section 1.1 before the concurrent `runQuery` loop.
  OK pages are pushed straight into `out.queries` and the render items. FALLBACK pages join the
  JS list.
- Keep a `wasmStats` counter (ok, fallback by reason, ms) and report it in replies, so the main
  thread can print `wasm-data: N pages, M fallbacks`.
- `release()`: nothing to do for WASM. The store is sealed.

**Verify mode** (`LITTLE_GATSBY_WASM_DATA=verify`)

- The worker runs both paths for every eligible page and uses the JS result.
- It compares `resultJson` bytes and `n`/`c`, and appends mismatches (the first 50) to
  `.cache/wasm-data-mismatch.jsonl` with the path and both outputs.
- The build prints the mismatch count and exits with a non-zero code when it is above 0 and
  `LITTLE_GATSBY_WASM_DATA_STRICT=1`.

**Phase B** (after parity is green), the main memory lever for workers: a **lazy datastore in
workers**.

- In `bootstrap.ts:676`, when `wasmData` is set, replace `ds.load()` with
  `ds.loadLazy()`. `LogFileDataStore` gets an `ensureLoaded()` that every read method calls.
- A fallback query, a plugin call or `nodeTypeOf` triggers the real load.
- Check that `buildSchema` with the inference snapshot reads no nodes. If it does, keep the eager
  load and document the cost.
- This removes the 55 MB index per worker on sites where everything runs in WASM.

## 7. Crate and package layout

**`crates/lg-data`** (a new workspace member in `crates/Cargo.toml`): `cdylib`, std,
`serde_json` only. The modules are listed below.

| Module        | Contents                                                                                                                                                                                                          |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `abi.rs`      | The exports. Per-thread scratch and output arena kept in `Cell`s (no `thread_local!` with destructors, see the lg-runtime caveats). No `static mut` engines: the store is reached through the sealed `AtomicPtr`. |
| `alloc`       | lg-abi's counting allocator, copied.                                                                                                                                                                              |
| `msgpackr.rs` | The record-aware reader (section 3.3). `lg-columns/src/msgpack.rs` covers the plain-msgpack parts.                                                                                                                |
| `ingest.rs`   | Structures, projection, cold detection, rows and the id table. The slot table and uuid parsing are copied from `lg-node-index/src/index.rs`.                                                                      |
| `index.rs`    | Sort orders, postings, reverse refs. Kernels adapted from `lg-columns` `engine.rs`/`column.rs`.                                                                                                                   |
| `plan.rs`     | Deserializes and validates the IR.                                                                                                                                                                                |
| `exec.rs`     | Execution and dependency collection.                                                                                                                                                                              |
| `json.rs`     | String escaping, plus JS number formatting copied from `lg-columns` `js.rs`.                                                                                                                                      |
| `date.rs`     | The `parseCanonical` grammar and the format program getters.                                                                                                                                                      |

- Copy code rather than depending on the spike crates, because their FFI state is not
  shared-safe.
- `lg-runtime` may be used as a path dependency for `snapshot.rs`.
- Panics must not hang other threads. Build with `panic = "abort"`. A trap in a worker surfaces
  as an exception in `runWasmBatch`; the worker then turns WASM off for itself and runs all its
  pages through JS.

**Build.** `packages/little-gatsby-wasm/scripts/build-data.mjs` runs
`cargo build -p lg-data --release --target wasm32-wasip1-threads` with the link flags of
`build-shared.mjs`: `--import-memory --shared-memory --max-memory=4294967296` plus the TLS and
stack exports. The output goes to `packages/little-gatsby-wasm/dist/lg-data.wasm`. Add the
script `build:data`.

**Tests**

- Rust unit tests: `cargo test -p lg-data`.
- `packages/little-gatsby/test/wasm-data.test.ts` is skipped when the wasm file is missing.

## 8. Parity test plan

1. **Fixtures.** A JS script, `packages/little-gatsby-wasm/scripts/gen-data-fixtures.mjs`,
   writes msgpackr-encoded nodes with the real `NODE_CODEC` options. They cover:
   - two-byte structures (more than 32 structures) and inline definitions;
   - ints at every width, posfixint against 0x40, f64, -0, NaN;
   - undefined, Dates in all four widths and invalid Dates;
   - Sets, references and BigInt;
   - unicode, control characters, U+2028, emoji.

   Rust tests decode the fixtures and compare against the JSON and flags the script expects.

2. **Unit parity in `wasm-data.test.ts`.** Build a small LogFileDataStore with posts, authors
   and categories. The data covers:
   - missing links, wrong-type links and duplicate tags;
   - null and missing dates and non-canonical dates;
   - mixed-type sort fields, which must be rejected;
   - bodies above and below the cold threshold.

   Run the five benchmark templates plus variants: aliases, fragments, `__typename`, skip/limit
   edges, an empty tag, more than 200 link deps. Compare `resultJson` and `n`/`c` against
   `runGraphQL` with `serializeDependencies`. Also fuzz escaping against `JSON.stringify`, run
   the date program against `formatCompiled` for random times, and compare sort orders against
   `sortByKeys`.

3. **Whole-site verify.** Run `LITTLE_GATSBY_WASM_DATA=verify` cold builds of benchmark-api:
   - at **20k pages**, small profile;
   - at **20k pages, large profile**, so author and category pages, links and elemMatch are
     covered (use the API server's profile and count options; add an env option to
     `api-server.mjs` if none exists);
   - at **400k**, small profile.

   Pass criteria: 0 mismatches, and 0 fallbacks on the five templates. The reported fallback
   reasons must be empty.

4. The existing `execute.test.ts`, `query-engine*.test.ts` and `date*.test.ts` must still pass
   with the flag off. Never run `test/build.e2e.test.ts` or the Markdown examples.

## 9. Measurement plan

- Use `bench.mjs --sites api` (cold, warm, post-edit, template-edit) with `measure.mjs` for peak
  PSS, at 100k and 400k. Interleave flag off and on as A/B/A/B.
- Do **two runs per setting at 400k** and one at 100k.
- Record:
  - whole-build peak PSS and its time;
  - per-worker V8 used/committed maxima and private WASM bytes, from the heap probe;
  - shared memory committed size;
  - ingest time, split into read, decode and index;
  - page-phase wall time and total build wall time;
  - the WASM ok/fallback counts;
  - workers' query ms versus render ms, from the timing line.
- At 400k, take one flag-on run with the heap probe sampling every 500 ms. It must show that the
  list/tag tail no longer raises PSS.

## 10. Expected effect, with reasoning

**Memory (cold 400k)**

- Today the peak is 2.8 GB, set by the list/tag tail. Each worker holds one or two
  `lazyViewCache` projections (96 MB live each, 390-790 MB committed with GC slack), plus the
  55 MB index and the NodeCache.
- With the WASM side, the views, slim sets, result caches and NodeCache are never built in
  workers. Every page of the five templates runs in WASM, and the worker heap stays near its
  code-and-render plateau: about 30-60 MB live and about 100-130 MB committed.
- The shared store adds about 150-250 MB **once**:
  - projected posts without body: about 130 MB of strings and values;
  - ids: about 10 MB;
  - one sort order (3 MB);
  - tag postings (about 6 MB);
  - per-thread scratch (a few MB).
- Expected peak: **about 1.6-1.9 GB**, against 2.8 GB. That is the main thread (0.7-0.85 GB),
  native memory (0.4 GB), 3 worker plateaus and the store, and it saves about 0.9-1.2 GB.
- Phase B (lazy index) saves another 3 × 55 MB live, about 0.25 GB committed.
- At 100k the gain is smaller, because the views were smaller, but the shape is the same.

**Time**

- The data side is 11-14 s of the 134 s page phase per worker.
- The bursts disappear: today all three workers stall together for about 6.5 s, and worker 2
  has a final burst of about 5.5 s. Their GC disappears too. Post pages lose the msgpackr
  decode, the JS executor and the result `JSON.stringify`, and keep one pread.
- Expected: the WASM data side costs about 2-4 s per worker, and the page phase is **8-12 s
  faster** at 400k. Less GC on the 4 oversubscribed cores helps render a little.
- Ingest adds about 1-3 s on the main thread, mostly hidden behind worker bootstrap.
- The ceiling is about 15 s, because render and file writes (86%) do not change.
- Warm and post-edit builds use the JS path below the threshold, so they are unchanged.

**Risks and mitigations**

1. **A parity bug changes HTML digests silently.** Mitigation: verify mode at three scales, and
   the flag is off by default.
2. **Shared-memory call overhead (about 2.6x) and allocator contention.** Pages are batched at
   up to 64 per call. Each thread allocates from its own arena. The main thread never calls
   during the page phase, so `atomic.wait` blocking it is moot.
3. **Memory never shrinks.** The store is sized once. Ingest windows are reused, and growth
   vectors are sized exactly with a pre-pass count per type, so the peak is the final size.
4. **Ingest cost on mid-size edits.** The threshold handles it. Persisting the image is the
   follow-up.
5. **Cold-field preads per page.** That is one about-2.3 KB syscall per post page, the same
   count as today's getNode.
6. **The plan lowering depends on resolver identity.** Wrapped resolvers fall back by design.
   Unknown directives on fields also fall back.
7. **Phase B laziness may be defeated by bootstrap.** If `buildSchema` or plugins read nodes,
   the index loads eagerly. Measure, and keep the result either way.
8. **A partitioned layout, Bun/JSC, and a shared Memory that cannot be cloned on some runtime.**
   Detect each one and turn the flag off with a warning.
9. **A trap in a worker.** The worker switches itself to JS, so the build still completes.

## Deviations

This section is about the implementation: `crates/lg-data`, `src/data.mjs`, `scripts/build-data.mjs`
and `test/data-smoke.mjs`. Each item says where the implementation differs from the spec above, and
why. `crates/lg-data/README.md` has the exact ABI and IR.

### Exports and imports

1. **Status codes and errors.**
   - The main-thread exports return a `u32` status. On 1, `lgd_error()` returns the message as
     `[u32 len][utf8]`.
   - `lgd_finish()` returns `[u32 len][stats JSON]`, or 0 on an error.
2. **Extra exports.**

   | Export                                                      | What it is for                                       |
   | ----------------------------------------------------------- | ---------------------------------------------------- |
   | `lgd_alloc` / `lgd_free`                                    | Each worker's stack and TLS block in the shared heap |
   | `lgd_plan_status`                                           | A plan's status after the seal                       |
   | `lgd_thread_bytes`, `lgd_thread_trim`, `lgd_thread_release` | Per-thread private bytes, for the governor           |
   | `lgd_bytes_in_use`, `lgd_bytes_committed`                   | Allocator and memory size                            |

   The WASM also exports `wasi_thread_start`, which is unused.

3. **Structures as JSON.** `lgd_set_structures` takes JSON (`[...ds.structures]`), not msgpack.
   Structure keys are strings, so JSON is simpler and loses nothing.
4. **All types are ingested.** `lgd_ingest_type` is called for every type of the store.
   - Its `typeIndex` is the store's type index from `typeIndexes`.
   - A type with `fields: null` in the config gets ids only.
   - This keeps collapsed dependencies right: an existing node of a type no plan reads (such as
     SitePage) must add its type to `c`, not stay in `n` as a missing id.
5. **WASI imports.** The module imports seven WASI functions, not six: `sched_yield` is the extra
   one. The stub in `data.mjs` covers any list.

### Plan IR

6. **Additions.**
   - A link filter carries `target`, the link's node type. `materialize` checks the resolved
     node's type against it.
   - `findMany` accepts `connType`, which `"typename"` in its selection needs. The form
     `{typename: name}` works too.
   - A variable may have a `default`.
   - `typename` ops are allowed at any level.
7. **Missing and null arguments.**
   - A variable used in a filter that is missing gives FALLBACK. graphql-js would drop the operand
     and filter on nothing, but the views' dependencies would still differ.
   - A missing `skip` or `limit` variable uses the default: 0, or everything.
   - A null `skip` or `limit` gives FALLBACK, as specified.

### Store

8. **Own value encoding.** Rows use the crate's own encoding (`val.rs`), not plain msgpack.
   - Nested objects refer to an interned _shape_ (key list) instead of repeating their keys. That
     saves memory for images, seo and avatar.
   - Shapes follow JS key order, which the spec did not cover: array-index keys first and
     ascending, and a repeated key keeps its first position and its last value.
   - A Date is stored as its f64 time value.
   - Undefined, cold and unrenderable values are 3-byte markers.
9. **Values.**
   - Non-cyclic structured-clone references (`69`/`70`, the same object twice in a node) decode to
     the target's value again, as msgpackr does. The spec made them unrenderable.
   - A cyclic reference is unrenderable.
   - Every msgpack _map_ is unrenderable, not just maps with non-string keys: `NODE_CODEC` leaves
     `mapsAsObjects` off, so msgpackr returns a `Map`.
   - `0xc1` is unrenderable.
   - Bundled strings (`62`) and unknown extensions are decode errors.
10. **Cold detection.**
    - A field is cold when the mean byte size of its _string_ values is at least 512 B, over the
      first 1024 records in **file** order. The spec said the type's first 1024 records.
    - A filter or sort on a cold field rejects the plan.
11. **Arena layout.** Rows live in 4 MiB chunks. A larger row gets its own chunk. The rows are not
    sized by a pre-pass count. There are no reallocation copies, so the peak equals the final size,
    plus the reused 8 MiB window.
12. **Read windows.** A window refill reads only up to the last record of the same type that starts
    within a window, plus 64 KiB. A sparse type, such as authors interleaved with posts, then
    doesn't read 8 MiB per record.
13. **Sealing.** `lgd_seal` publishes a `Box<Store>` through an `AtomicPtr` (Release / Acquire).
    - There is no hazard-slot reclamation: a superseded store is leaked. That is one per seal, so
      one per build and memory.
    - `lg-runtime` is not a dependency.

### Indexes

14. **Mixed sorts are found while building the keys.** A sort field holding an empty array, an
    array whose first element is a Date, null or a non-scalar, an object, or an invalid Date counts
    as mixed. JS `keyCompare` returns undefined for these, and the plan is rejected.
15. **Link filters reject the plan on non-id values.** A link-filter field holding anything but id
    strings (or lists of them) or null rejects the plan when the index is built.
16. **Index layout.**
    - Reverse link refs are a CSR array by target position, not a map keyed by id.
    - Postings are separate maps for strings and numbers, plus two lists for booleans.
    - Both are built in list order, for sequential row reads, and each list is then sorted by rank.
    - Sort orders use 128-bit order-preserving prefixes with a full UTF-16 compare where the prefix
      doesn't decide, and an unstable sort with a position tie-break. A unit test checks this
      against `keyCompare`.

### Tests

17. **Fixtures.**
    - `scripts/gen-data-fixtures.mjs` writes `values.json`, the msgpackr values.
    - It then runs `test/data-smoke.mjs --posts 40 --write-fixture`, which writes `site/`: a store,
      the plan IRs, and the expected results from little-gatsby's own `runGraphQL` and
      `serializeDependencies`.
    - `cargo test -p lg-data` checks both. The JS smoke test runs the same comparison through WASM
      at any scale.
    - `test/wasm-data.test.ts` (in little-gatsby) is the integration agent's job.

## Implementation status (prototype)

### Done

- The crate (`crates/lg-data`), its WASM build (`pnpm --filter little-gatsby-wasm build:data`,
  `dist/lg-data.wasm`, about 0.5 MB) and the JS glue (`src/data.mjs`).
- `data.mjs` provides:
  - `createDataHost` with `build`, `workerData` and `releaseWorker`;
  - `attachData` with `runBatch` and `detach`;
  - `projectionOf` and `storeInputs`.

### Not done

These belong to the little-gatsby integration:

- `wasm-data/lower.ts`, the resolver kinds, and `compileFormatTokens`;
- the worker and governor wiring;
- the flag, verify mode, and Phase B.

### Parity

The test is `test/data-smoke.mjs`. It covers the five benchmark-api templates and 9 variants:
aliases, `__typename`, multi-field sort, Date leaves of Date objects, unsorted `eq`, `in` with a
list variable, Int `eq`, skip/limit edges, more than 200 link dependencies, and `id` leaves.

The data includes these edge cases:

- missing, wrong-type and empty links, and a link to a non-projected type;
- duplicate and empty tags;
- Date objects, date-only strings and a non-canonical date;
- unicode, control characters, U+2028, quotes and a lone surrogate;
- a float in an Int field;
- null objects and lists;
- more than 32 record structures, a mixed field and unrenderable fields.

The results, with every page compared byte for byte (data, `n` and `c`) against `runGraphQL` plus
`serializeDependencies`, on the main thread and on 2 workers attached to the same memory:

|  Posts |  Pages | Identical | Fallbacks |
| -----: | -----: | --------: | --------: |
|     40 |    101 |        99 |         2 |
|    600 |    689 |       682 |         7 |
| 50,000 | 52,559 |    52,553 |         6 |

Every fallback is a page where the JS path reports an error (the float in an Int field), or a page
that reads the non-canonical date. That date goes to dayjs in JS. The 4 plans that must be
rejected are rejected.

`cargo test` (the whole workspace, `--release`) passes. That includes the 12 lg-data unit tests
and the 3 fixture tests (msgpackr values, str16/str32, site parity).

### Speed

These numbers are from the smoke test, on this 4-core machine. They are not from a little-gatsby
build.

- **Per page, on one thread:** about 34-42 µs per page in WASM, against 243-270 µs for JS
  (`runGraphQL` + `JSON.stringify` + `serializeDependencies`), at 50k posts. That is about 6-7 times
  faster.
- **With 2 workers running at once:** 42-65 µs per page in each worker.

**Store build at 400,000 posts**, with the five benchmark plans only: about 2.0-2.3 s in WASM. The
read and index steps were measured after the optimizations in items 12 and 16; the 14-plan builds
were measured before them.

| Step                     |        Time |
| ------------------------ | ----------: |
| Read                     |      0.14 s |
| Decode                   |  0.85-1.0 s |
| Date order               | 0.26-0.43 s |
| Tag postings             |      0.10 s |
| Author and category refs |      0.20 s |

All 14 plans of the smoke test took 4.6 s at 400k. That build has 6 sort orders, 5 posting sets and
3 refs.

### Memory

**Shared memory at 400k posts**, five plans: 391 MB committed. The smoke data has the large
profile's fields (1-3 images, seo, author, categories, related), so its rows are larger than the
small profile's.

| Part    |   Size |
| ------- | -----: |
| Rows    | 295 MB |
| Ids     |  16 MB |
| Indexes |  12 MB |

For the small profile (`title`, `slug`, `excerpt`, `description`, `date`, `tags` and
`readingTime`; `body` stays cold), rows should come to about 130-150 MB at 400k. That is an
estimate, not a measurement.

**Per worker:**

- Private WASM bytes: 0.4-1.8 MB (input and output buffers).
- Instantiation on the shared memory: about 0.3 ms.

### Open points for the integration

- **The lowering's output must match the IR exactly.** `test/data-smoke.mjs` has hand-lowered IRs
  for the five templates and can serve as the golden reference.
- **Read the store's fields with care.** `storeInputs(ds)` reads `LogFileDataStore`'s private
  fields `byType`, `addresses`, `typeIndexes`, `structures`, `dataFile` and `dataId`. A TS port
  should add a public accessor.
- **Handle traps.** A trap (panic) in a worker surfaces as an exception from `runBatch`. The worker
  must catch it and switch to JS.
- **Decode is the largest ingest cost at 400k.** If ingest above 3 s matters, persist the image
  (design section 5).

## Integration (little-gatsby, behind `LITTLE_GATSBY_WASM_DATA`)

The data side is wired into the query workers. With the flag unset nothing changes (the workers
only load the module code of `wasm-data/worker.ts`).

| Env                                | Effect                                                                                                                       |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `LITTLE_GATSBY_WASM_DATA=1`        | Supported queries run in WASM, everything else in JS                                                                         |
| `LITTLE_GATSBY_WASM_DATA=verify`   | Both paths run, the JS result is used; differences are counted and the first 50 written to `.cache/wasm-data-mismatch.jsonl` |
| `LITTLE_GATSBY_WASM_DATA_STRICT=1` | With `verify`: the build fails on any mismatch                                                                               |
| `LITTLE_GATSBY_WASM_DATA_MIN`      | The least pages to query with supported queries (default 2000); below it no store is built                                   |
| `LITTLE_GATSBY_WASM_DATA_FILE`     | The module (default `packages/little-gatsby-wasm/dist/lg-data.wasm`)                                                         |

Files (`packages/little-gatsby/src/node/`):

- `wasm-data/lower.ts`: `lowerQuery(schema, document)`, the IR of section 2. Its output equals the
  hand-lowered IRs of `test/data-smoke.mjs` (`node test/data-smoke.mjs --lower` checks it).
- `wasm-data/runtime.ts`: a TS port of `src/data.mjs` (host and worker glue).
- `wasm-data/host.ts`: `prepareWasmData`: lowers the query texts, counts the pages to query, creates
  the shared memory and the per-worker stacks, and builds and seals the store. Types a plan reads
  that have no nodes (Author in the small profile) are added as empty types.
- `wasm-data/worker.ts`: the worker's runner (attach after the seal, batches of 64, counters).
- `schema/resolver-kinds.ts`: the resolver tags (`findOneResolver`, `findManyPaginatedResolver`,
  `linkResolver`, `dateResolver`); `schema/date.ts` `compileFormatTokens`;
  `query/execute.ts` `collectFields`; `query/graphql-runner.ts` `preparedDocument`;
  `LogFileDataStore.persistedImage()`.
- `build/index.ts`, `build/query-workers.ts`, `build/query-worker.ts`, `build/memory-governor.ts`.

How a build uses it:

1. Only in the parallel query-worker path, first worker run only (the second run, for pages that
   read SitePage nodes, stays JS). Queries in the main thread (small or incremental builds) stay JS.
2. `prepareWasmData` runs after persist and the query-text dedupe. The workers are spawned with
   `wasmData` (module, shared memory, own stack/TLS, a shared Int32 state, each plan's variable
   names), then the main thread builds and seals the store synchronously, while the workers
   bootstrap. No dispatch can happen before the seal (the main thread's event loop is busy), and a
   worker attaches lazily on its first query message. The state carries the status (1 sealed, 2
   failed: all JS), the plan ids (-1 rejected) and counters the workers add to.
3. In `handle("query")`, eligible pages (a query, no valid result, plan accepted, not deferred,
   variables that are JSON primitives or lists of them) run in batches of 64 before the JS loop;
   OK pages get `resultJson = {"data":…,"pageContext":…}`, `hashString` and the `QueryRecord` from
   the returned `n`/`c`. FALLBACK pages, and every page after a trap, run in JS.
4. The memory governor counts a worker's private WASM bytes (`WorkerControl.WASM`) with its heap.
   The shared store is in the main process's memory, which the sampler measures anyway; there is no
   separate reservation.
5. The build logs `wasm-data: N pages in WASM (…s in the workers), M fallbacks (reasons)`.

Not done: Phase B (lazy datastore in workers), a persisted image, the main-thread query path.

### Results (benchmark-api, 4 cores, 15 GB)

Correctness:

- 2,000 posts, large profile (posts, 200 authors, 30 categories, 2,352 pages): flag on vs off for a
  cold build, a warm build, one post edited, the post query edited (2,000 dirty pages, in WASM) and a
  second warm build. `public/` (without `assets/`) is identical every time, and so are `r`/`n`/`c`
  of every page in `query-state.json`. `verify`: 2,350 pages in WASM, 0 fallbacks, 0 mismatches.
- 100k pages, small profile, `verify`: 100,001 pages in WASM, 0 fallbacks, 0 mismatches.
- `test/wasm-data.e2e.test.ts`: verify + strict, cold on/off, an edit build, a warm build.

Cold builds, peak PSS from `measure.mjs`:

| Pages | Flag |                           Wall |                      Peak PSS |         Query busy (all workers) |
| ----: | ---- | -----------------------------: | ----------------------------: | -------------------------------: |
|  100k | on   |                 49.0 s, 54.5 s |                856 MB, 867 MB |                    1.6 s in WASM |
|  100k | off  | 45.2 s, 58.3 s, 58.6 s, 44.1 s | 1,420, 1,413, 1,377, 1,406 MB |                                  |
|  400k | on   |               161.5 s, 212.9 s |            1,812 MB, 1,806 MB | 7.7 s, 8.4 s (5.3–5.8 s in WASM) |
|  400k | off  |               182.8 s, 179.7 s |            2,672 MB, 2,972 MB |                   43.4 s, 44.5 s |

- Memory: about −0.55 GB at 100k (−39%) and −0.9 to −1.2 GB at 400k (−32% to −39%).
- Store at 400k: 1.99–2.21 s on the main thread (decode 0.73–0.92 s, index 0.42–0.47 s), 233–235 MB
  shared memory; at 100k 0.74–0.78 s, 91–99 MB.
- Time: the workers' query time drops from ~44 s to ~8 s at 400k, but wall time is dominated by
  rendering (360–500 s of worker time), which varied a lot between runs (the 212.9 s run spent
  502 s rendering against 360–370 s in the others). Two runs per setting cannot resolve a wall-time
  difference of this size; it is not worse beyond the noise in three of four runs.
