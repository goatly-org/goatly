# lg-columns

Slim rows, typed columns and sort/filter/in/distinct kernels for the lazy path of the query engine
(`packages/little-gatsby/src/node/schema/query-engine.ts`). This covers raw plans only: no
resolvers, no regex/glob. It is part of the Rust/WASM spike (see
`packages/little-gatsby-wasm/spike-plan.json`). Builds are not wired to it.

What it replaces, for raw plans:

- query-engine.ts `slimSetOf`/`scanNodes`, `lazyIds`, `project`/`lazyViews`, `lazyIndex`/`listCandidates`, `sortOrder`/`filterAndSort`, `unionOfPositions` and `lazyResultCache`
- the semantics of `compareAscending`, `compileLeaf` and `compileFilter`
- resolvers.ts `distinct`/`min`/`max`/`sum` over raw fields, and the slicing in `paginateIds`

What stays in JS: plan selection (`treeNeedsResolve`, `normalizeSort`), graphql-js, the
materialisation of result nodes (`queryResultNodes`), regex/glob, resolver-backed fields, and every
case the kernels report as unsupported.

## Design

**Slim rows** (`src/columns.mjs` `SlimRowWriter`). Sourcing writes one row per node to a segment
file as `[u32 ordinal][u32 len][msgpack map]`.

- The map holds the node's top-level fields that are below `SLIM_OMIT_BYTES`. This is the same
  rule as `slimSetOf`; `sizeUpTo` is copied verbatim.
- It is packed by msgpackr `Packr({ useRecords: false, structuredClone: false, moreTypes: false })`,
  which writes plain msgpack.
- Fields that are left out, or that are not plain (Map, Set, class instances, typed arrays,
  BigInt), are listed in a `"\0lg": { o: [...], q: [...] }` entry.
- `undefined` top-level fields are dropped, which is the same as missing for every operator.
- A later row for the same ordinal replaces the earlier one.

**Columns** (`column.rs`). A column is built lazily for one (type, path, generation). One pass
streams the whole slim file to WASM in 1 MiB windows (`fs.readSync` straight into `scratch_in`)
and builds every pending column of the type at once. Each column holds:

- per position (insertion order): a `u8` tag (missing, null, false, true, num, str, arr, obj) and a
  `u32` value (an index into `f64 nums`, a dictionary id, or an array index);
- arrays as start/len into flattened element tags and values;
- strings interned in an arena with `u32` offsets, plus a rank in UTF-16 code-unit order that is
  computed once. Comparison is by bytes, with a fix-up only when U+E000..U+FFFF meets a
  supplementary code point. The interning hash table is dropped after the pass, and operand
  lookups use binary search by rank.

Values follow `getValueAt`: it flattens through arrays and treats a missing parent as undefined.
Flags record what the kernels cannot answer exactly:

- opaque values (msgpack ext, bin, int64 = Date, undefined, Buffer, BigInt);
- fields left out of a row;
- a string on the path;
- an array on the path (filters test "some element" there);
- nested arrays;
- objects.

**Sort** (`engine.rs sort_permutation`). Each row gets one `u64` key per sort key:

- numbers and booleans use order-preserving f64 bits;
- strings use their rank;
- nil (null, undefined, NaN) becomes `MAX` for ascending and `0` for descending, so nil sorts last
  ascending and first descending, as `compareAscending * -1` does;
- descending keys are complemented.

Sorting `(key, position)` pairs gives the stable order with ties in insertion order, and the
result is a permutation plus a rank array (`sortOrder`). A column is unsupported for sorting if
`compareAscending` is not a consistent order on it: it mixes numbers and strings, or it has an
empty array, an array starting with null/NaN/an object, or objects. In those cases the TS result
depends on V8's sort algorithm.

**Filters** (`engine.rs compile_leaf/eval`). A filter is an AND of leaves on absolute paths. This
is exactly `compileFilter`'s nesting when no array or string lies on the path.

| Operator                    | Semantics                                                                              |
| --------------------------- | -------------------------------------------------------------------------------------- |
| `eq` / `ne`                 | `looseEq` null rules; arrays: `some` over elements, `eq null` means length 0           |
| `in` / `nin`                | Set semantics (SameValueZero); `null` matches null/undefined; arrays: `some` / `every` |
| `gt` / `gte` / `lt` / `lte` | `some` over arrays, skipping null; JS relational coercion                              |

For the comparisons:

- string vs string compares by rank threshold;
- otherwise both sides are converted with `Number()`. JS passes `Number(operand)` with every
  operand, and the per-dictionary `Number(s)` follows StringToNumber in `js.rs`.

The first `eq` of a string, or else an `in` of strings, uses postings: CSR from dictionary id to
ascending positions, built on first use. This mirrors `findIndexable`/`listCandidates`. Candidates
are then filtered, and ordered by the sort's rank array when the query has a sort.

**Results** are cached per plan handle, with the same total bound as TS (4M items):

- no filter and no sort: borrowed `0..n`;
- sort only: the borrowed sort permutation;
- anything else: an owned vector.

`run` returns `ptr`/`len` of the page (after skip/limit) and `totalCount`. JS maps positions to ids
through the type's id array (`getNodeIdsByType`, one per generation).

**distinct / min / max / sum** run over the page of a plan:

- distinct uses `String(v)`, including JS `Number::toString` for numbers and `"true"`/`"false"`;
  it flattens fully (`flat(Infinity)`), sorts in UTF-16 order and dedupes;
- min/max/sum use `Number(x)` over one array level, with `Math.min`/`Math.max` -0 rules, and sum
  in result order.

**Images** (`image.rs`). These hold the complete columns, permutations and postings of a type:

- a header with magic `LGIM`, version, kind 3, generation, checksum and length;
- then little-endian vectors padded to 8 bytes;
- loading is one memcpy per vector, and a checksum mismatch is refused.

A worker can load the main thread's image instead of scanning the rows.

## ABI (raw `extern "C"`, numbers only, see `src/lib.rs`)

| Export                                                                       | Input                                      | Output (`scratch_out`)                          |
| ---------------------------------------------------------------------------- | ------------------------------------------ | ----------------------------------------------- |
| `col_set_type(type, ptr, count)`                                             | u32 ordinals in insertion order            |                                                 |
| `col_invalidate(type)`                                                       |                                            |                                                 |
| `col_plan(len) -> handle`                                                    | plan in `scratch_in` (format in `plan.rs`) |                                                 |
| `col_plan_free(handle)`                                                      |                                            |                                                 |
| `col_require(type, len) -> pending`                                          | u32 count + paths                          |                                                 |
| `col_pass_begin(type)` / `col_pass_feed(len) -> consumed` / `col_pass_end()` | row records in `scratch_in`                |                                                 |
| `col_run(handle, skip, limit) -> status`                                     |                                            | u32 status, ptr, len; f64 totalCount at +16     |
| `col_distinct(handle, pathLen, skip, limit)`                                 | path                                       | status, ptr, len of `[u32 n]([u32 len][utf8])*` |
| `col_aggregate(handle, pathLen, kind, skip, limit)`                          | path                                       | status, has; f64 value at +16                   |
| `col_image(type, generation)` / `col_image_load(type, ptr, len)`             |                                            | status, ptr, len                                |
| `col_bytes() -> f64`                                                         |                                            |                                                 |

`lg_abi`'s `lg_scratch_*`, `lg_alloc`/`lg_free` and `lg_bytes_in_use`/`committed` are exported as
well.

Status codes: 0 = ok, 1 = need columns (the shim runs a pass and asks again), 2 = unsupported (the
JS engine answers), 3 = bad handle. A `limit` below 0 means no limit.

JS shim (`packages/little-gatsby-wasm/src/columns.mjs`):

- `SlimRowWriter`;
- `WasmColumns` with `setType`, `planFor(type, filter, sorts, { isLeaf, isRaw })` (cached by the
  same key as `resultKey`, returns `FALLBACK` for regex/glob/elemMatch, non-JSON operands, and any
  filter/sort path through a field with a custom resolver), `query`, `queryIds`,
  `distinct(h, path, skip, limit, { isRaw })`, `aggregate(..., { isRaw })`, `prepare`,
  `image`/`loadImage`, `bytesInUse`.
- `isRaw(path)` is required: the kernels only see stored values, while the query engine
  materializes resolver fields (`treeNeedsResolve`: `@link`, `@proxy`, `createResolvers`). Without
  it, `@proxy` fields read as missing and `distinct(author)` returned raw link ids where TS returns
  `[object Object]` (found in review; bench/columns-parity.mjs part C covers it).
  `bench/columns-ts.mjs` `schemaPaths(schema, type)` gives `{ isLeaf, isRaw }` from the schema.

## Parity

- `cargo test --release -p lg-columns --target-dir crates/target/lg-columns` runs 17 native
  golden tests, all passing. They cover:
  - nil ordering asc/desc, ties, array first elements, unsupported mixes, UTF-16 order, multi-key;
  - eq/ne null rules, in/nin with null, JS comparison coercion, nested paths with an EMPTY parent;
  - opaque and left-out fields, indexed in + sort + pagination;
  - distinct, min/max/sum, image round trip and corruption, rows split across windows, later rows
    winning;
  - `Number::toString`, StringToNumber.
- `node --expose-gc bench/columns-parity.mjs [--posts 5000] [--cases 10000] [--seed 1]` checks
  against the real TS engine (`dist`: `runQueryIds` on a `LogFileDataStore` with the
  benchmark-api schema, `paginateIds` slicing, resolvers.ts `distinct`/`min`/`max`/`sum`):
  - A, benchmark-api queries: 284/284 equal with 0 fallbacks. These are 250 list pages, the
    createPages `allPost`, `distinct(tags)`, 20 tag pages, 7 other raw shapes, 3 aggregates and
    `allAuthor`/`allCategory`.
  - B, randomized: 10 data sets x 1,000 query cases plus distinct/aggregate cases, over the
    tricky values listed in the spike plan. Seeds 1/2/3 gave 5,755/6,269/5,642 equal,
    6,245/5,731/6,358 fallback and **0 differ**. The fuzz deliberately mixes "wild" columns
    (numbers and strings together, objects, nested arrays, Dates), so roughly half the cases fall
    back by design.
  - C, resolver fields and changes (added in review): posts with the large profile's `@link`
    author/categories and an `@proxy` field; the author/category template queries, sorts on
    `author.name`, `distinct(author|categories|alias)` and raw queries, before and after 10%
    updated (a later slim row of the same ordinal), 5% deleted and 50 added posts: 22 equal,
    20 fallback (every resolver path), 0 differ on seeds 1/2/3. The real API site's author and
    category pages therefore fall back to JS (they filter through `@link` / `elemMatch`).
- Plan slots are reused through a free list: `plan()` scanned all plans for a free slot, which
  made one plan per page quadratic (100k `slug: { eq }` plans: 90 µs/query before, 4 µs after).

## Left out / simplifications

- `elemMatch` is a fallback. It would need element-space columns.
- So are filters through arrays (`some` semantics on nested object lists) and sorts on mixed
  number/string columns.
- Interface/union queries (several node types merged by counter) are not handled. A plan covers
  one type.
- Columns are rebuilt per generation (`setType`/`invalidate`). There is no incremental update of
  a column when one node changes.
- The slim segment file is streamed whole on each pass, including other types' rows. There is no
  per-type segment or `(off, len)` table (lg-node-index would own `slimOff`/`slimLen`).
- `firstOnly` is applied by the caller (limit 1), like `runQueryIds`.
- The 4M-item result bound evicts all other owned results at once, not by LRU.
- Field names that are `Object.prototype` properties (`constructor`, `toString`) behave like
  missing fields here. In JS they read the inherited property.
- `Math.max(...values)` over more than about 120k values throws a RangeError in V8. The kernel
  returns the maximum.
- Hex literals in StringToNumber longer than 128 bits are approximated.
- Nothing is integrated behind `LITTLE_GATSBY_WASM=1`. That is the follow-up.
