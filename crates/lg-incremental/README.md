# lg-incremental

The incremental build state of little-gatsby, in Rust, compiled to `wasm32-unknown-unknown`. It
holds compact page rows, node digests, classify, the worker record merge, the unchanged-HTML
decision, deleted paths, a binary state image and an output manifest. It is a spike: it is not wired
into builds.

It replaces these parts of `packages/little-gatsby/src/node`:

| TS today                                                                                                                                    | here                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `build/incremental.ts` QueryState JSON (`nodes` map of `[digest, type]`, `pages` map of `{q, r, n, c}`), `readQueryState`/`writeQueryState` | node table + page rows in one binary image (`inc_load` / `inc_serialize`)                                                               |
| `applyNodeChanges`, `currentNodeStates`, `diffNodeStates`                                                                                   | `inc_nodes_begin` / `inc_add_node_changes` / `inc_nodes_end` (changed bitset + changed-type mask; `full` mode diffs a complete listing) |
| `pageQueryHash` + `classifyPages` (incl. `existsSync` at incremental.ts:277)                                                                | `inc_set_pages` + `inc_classify` with an output manifest                                                                                |
| build/index.ts:289-343 (classification, the `nextQueries` copy of clean pages)                                                              | done inside `inc_classify` (clean rows copy `r`/deps/mask)                                                                              |
| `serializeDependencies` (MAX_NODE_DEPENDENCIES collapse) + query-workers.ts:886-954 merge + index.ts `recordQuery`                          | `RecordEncoder` (worker side, JS) + `inc_add_records`                                                                                   |
| `htmlDigest` + index.ts:684-702 unchanged loop (2×`existsSync`) + query-worker.ts:332-352 skip check                                        | `inc_unchanged_html(ssrHash)`                                                                                                           |
| index.ts:784-802 deleted-page cleanup (the `current` Set of 2N path strings)                                                                | `inc_deleted_paths` (flags per path: delete html / page-data)                                                                           |
| `build/state.ts`, `build/partitioned-state.ts` (`split`/`writePartitions`/`readPartitions`, pending marker)                                 | `inc_serialize(layout, pending)`, `inc_load_head`/`inc_load_chunk`/`inc_load_finish`                                                    |

These stay in JS: `nodeDigest` (the object walk), `contextJson` (JSON.stringify with the Set/Map
replacer, copied verbatim into the shim), the hex result hash (`hashString`), and all file I/O
(readdir, existsSync, readSync and writeFileSync on views).

## Files

- `src/state.rs`: the state (`State`). It covers node changes, pages, classify, records,
  unchanged html, deleted paths, the output-path mapping (`html_key`/`pd_key`, a port of
  utils/paths.ts) and the readers.
- `src/image.rs`: the single image and the partitioned layout (serialize and load).
- `src/intern.rs`: the byte-string interner (an arena, offsets, a hash per entry, an
  open-addressing slot table).
- `src/hash.rs`: the 64/128-bit hash (see the hash caveat under "Left out").
- `src/lib.rs`: the raw `extern "C"` ABI (`inc_*`) and `lg_abi::export_abi!()`.
- `tests/parity.rs`: the native parity tests.
- Shim: `packages/little-gatsby-wasm/src/incremental.mjs` (`WasmBuildState`, `RecordEncoder`,
  `listOutputs`).
- Benches: `packages/little-gatsby-wasm/bench/incremental.mjs` (microbench),
  `bench/incremental-parity.mjs` (parity with the real TS) and `bench/incremental-data.mjs`
  (shared data).

## Data layout

- **Types**: an interner of type names. Each type ordinal `t < 62` gets its own mask bit `1 << t`.
  Bit 62 (OTHER) is shared by every type from 62 on, and bit 63 is `ALL_TYPES` (`"*"`).
- **Nodes**: an interner of node keys, plus `digest u64`, `ty u16` and `live u8` per ordinal (about
  50 B per node).
  - Key format: a lowercase canonical UUID is `0x00` followed by 16 bytes. Any other id is `0x01`
    followed by its utf8, so exact string equality is kept.
  - Digests are today's 16-hex `nodeDigest`, parsed losslessly into a u64.
  - Ids of nodes that do not exist yet but are referenced as dependencies are interned with
    `live = 0`.
  - Ordinals are append-only, so dependency arrays and node partitions stay stable.
- **Page rows**: a path interner plus one 56-byte `Row` per page:
  - `q`: the query hash of (component query hash, path, matchPath, componentPath, context JSON)
  - `r`: the result hash, the first 8 bytes of today's sha1 hex
  - `html`: `mix(hm, r)`
  - `hm`: the hash of (componentChunkName, matchPath)
  - `mask`: the connection types
  - `dep_off`/`dep_len`: the node ordinals in a u32 arena
  - `comp`: the component index
  - `flags`: RESULT, OUT_HTML, OUT_PD, GONE, HTML, WEIRD

  The previous table, loaded from the image, and the current table (`set_pages`) both live in the
  instance. Pages are addressed by ordinal, their index in the `pages` array that JS passes, so no
  per-page strings cross the boundary.

- **Single image** (`lg-incremental/state.bin`): `LGIM` header, then a section table, then
  8-aligned raw sections (meta strings, types, node arena/offs/hashes/slots/digest/type/live, path
  arena/offs/hashes/slots, rows, deps). The checksum covers everything after the header.
  - Load is a memcpy of each section into its Vec, followed by range validation. The slot tables
    are stored, so nothing is re-hashed.
  - JS reads the file straight into an `lg_alloc` buffer with `fs.readSync`, without a JS Buffer.
- **Partitioned** (`lg-incremental/state/`): content-addressed chunks named by the hex of their
  128-bit digest, plus `head.bin`, which is written last with tmp+rename. Files the head does not
  list are deleted unless the state is pending.
  - Node chunks hold 8,192 ordinals each.
  - Page chunks are cut by content: after a row whose path hash matches 1/2048, with a minimum of
    64 KB and a maximum of 1 MB. Inserting or deleting a page therefore changes one or two chunks,
    not every later chunk.
  - Nothing changed: the same bytes, and only the head is rewritten.
  - On load, every chunk is verified against its name, and the interners are rehashed (about 1 ms
    per 20k entries).
- **Pending image** (`serialize(pending = 1)`, written before rendering): dirty rows have no
  RESULT, no row keeps an html digest, `ssr = ""`, and paths of the previous state that are no
  longer pages are kept as GONE. This matches today's pending query state and the
  `markHtmlPending` behaviour: the next build re-renders everything and still cleans up the gone
  paths.
- **Node compaction**: on serialize, ids that are neither live nor referenced are dropped once they
  number more than 1,024 and more than 1/4 of all ids. Compaction is deterministic.

## Output manifest

`classify(publicDir, { manifest })` replaces the per-page `existsSync` calls:

- `"dirs"`: `inc_output_dirs` returns the few parent directories of all page outputs (for example
  `""`, `posts`, `page-data/posts`, `page`, `tags`). JS reads each with one `readdirSync` and
  passes the entries back. A page counts as present when its page directory (for example
  `posts/a`, `page-data/posts/a`) or its top-level file (`404.html`) is listed. This mode finds
  deleted page directories, but not a single file deleted inside a page directory.
- `"stat"`: `existsSync` of both files per page, with the results passed to Rust. This is today's
  check.
- `"listing"`: one recursive `readdirSync(publicDir)`. It is exact, but it needs one readdir per
  page directory, and at 20k pages it was about 5x slower than 2N existsSync. With one directory
  per page, a full listing can never beat stat.
- `"trust"`: the previous build's output flags, with no file system access.
- `"auto"` (the default): `"dirs"` when `publicDir/.lg-output-generation` matches the image's
  output generation, otherwise `"stat"`. `WasmBuildState.writeSentinel` writes the sentinel after
  a completed build.

classify checks page-data only, like `classifyPages`. The unchanged-HTML decision needs both
files, like index.ts:684-702.

## ABI (`inc_*`, plus lg_scratch_in/out, lg_alloc/free, lg_bytes_in_use/committed)

| export                                                                                       | input                                                                                                            | output (scratch-out)                                                                 |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `inc_reset()`                                                                                |                                                                                                                  |                                                                                      |
| `inc_load(ptr,len) -> ok`                                                                    | single image                                                                                                     |                                                                                      |
| `inc_load_head(ptr,len) -> ok`, `inc_load_chunk(i,ptr,len) -> ok`, `inc_load_finish() -> ok` | head / chunk files in order                                                                                      | `[nodeChunks, pageChunks]` + 32-byte names                                           |
| `inc_prev_meta() -> len`                                                                     |                                                                                                                  | packed [schema, ssr, generation, outputGeneration]                                   |
| `inc_intern_types(len) -> n`                                                                 | packed names in scratch-in                                                                                       | u32 ordinals                                                                         |
| `inc_set_components(len)`                                                                    | packed (componentPath, chunkName, query)*                                                                        |                                                                                      |
| `inc_begin(len)`                                                                             | packed [schemaHash]                                                                                              |                                                                                      |
| `inc_nodes_begin(full)`, `inc_add_node_changes(ptr,len)`, `inc_nodes_end() -> live`          | NodeChangeBatch `[u32 n]([u8 op][u32 len][id] op=1: [u16 type][u8 len][digest])*`                                | `[live, changed, ids]`                                                               |
| `inc_reserve_pages(n, pathBytes)`, `inc_set_pages(ptr,len)`                                  | PageBatch `[u32 n]([u16 comp][u32 len][path][u32 len][matchPath][u32 len][context JSON])*`, up to 1 MiB per call |                                                                                      |
| `inc_manifest_clear()`, `inc_manifest_add(len)`, `inc_output_dirs()`                         | packed paths relative to publicDir                                                                               | `[ptr, len]` of the packed dirs                                                      |
| `inc_classify(ptr,len,mode) -> dirty`                                                        | mode 0 trust, 1 listing at ptr, 2 file manifest, 3 dir manifest                                                  | `[dirtyPtr, n, allReason, new, query, node, type, missing, weird, clean]`            |
| `inc_add_records(ptr,len)`                                                                   | RecordBatch `[u32 n]([u32 ord][u64 r][u32 nn]([u32 len][id])*[u32 nc]([u32 len][type])*)*`                       |                                                                                      |
| `inc_unchanged_html(len) -> render`                                                          | ssrHash bytes                                                                                                    | `[renderPtr, n, skipped]`                                                            |
| `inc_deleted_paths() -> n`                                                                   |                                                                                                                  | `[ptr, len]` of `[u32 n]([u8 flags][u32 len][path])*` (1 html, 2 page-data, 4 weird) |
| `inc_serialize(layout, pending, len) -> parts`                                               | packed [generation, outputGeneration]                                                                            | 48 B per part: `[kind, ptr, len, reused]` + 32-byte name                             |
| `inc_release_output()`, `inc_rows()`, `inc_heap()`                                           |                                                                                                                  | rows view / byte breakdown                                                           |

Crossings: O(1) per build for load, classify, toRender, deleted and save. Pages and node changes
cross in batches of up to 1 MiB (about 10k pages). Records cross per worker message of 50 pages,
in a transferable buffer.

## Parity status

- **Native tests** (`cargo test --release -p lg-incremental --target-dir crates/target/lg-incremental`):
  8/8 pass, plus 1 hash unit test. The tests compare against a string-based reference model that
  transliterates classifyPages, applyNodeChanges, serializeDependencies, the unchanged loop and the
  deleted cleanup. They cover:
  - scenarios (a)-(e) and more: another type changed, a missing dependency created, schema changed,
    SSR changed
  - full node listing with deletions
  - partitioned round trip: byte-stable when nothing changed, at most 4 new chunks after one edit
  - pending image semantics
  - damaged images rejected
  - output path mapping against paths.ts
  - the dir-manifest mode
- **JS parity** (`node bench/incremental-parity.mjs --n 20000`): 37/37 checks pass. The script
  generates API-shaped data and the previous state with the real `build/incremental.js` and
  `build/state.js` (dist), then compares the dirty sets (real `currentNodeStates` +
  `classifyPages`), the render sets (index.ts:684-702 loop) and the deleted outputs
  (index.ts:784-802) for:
  - (a) nothing changed
  - (b) one post edited, with the listing, dirs and stat manifests
  - (c) one post deleted and one page-data file deleted (listing, stat), and a page-data directory
    deleted (dirs)
  - (d) a template query changed
  - (e) a context changed
  - (f) sentinel or trusted manifest
  - (g) schema changed

  It also checks the single-image byte round trip and partitioned byte stability (one post edited
  wrote 3 of 9 chunks at 20k). Also passes 37/37 at `--n 400000` (6.6 min, mostly site generation).

- **Edge-case chain parity** (`node bench/incremental-edge.mjs`): 59/59 checks. Ten builds in a
  chain (each loads the state the previous one saved, TS through the real `openBuildState`,
  `currentNodeStates`, `classifyPages`, `markHtmlPending` + the pending `writeQueries` copy):
  unicode paths, `/a` next to `/a/`, `/`, `/404.html`, a matchPath page, undefined/Set/Map/bigint
  contexts, a context larger than the 1 MiB scratch region, > 200 dependencies with missing ids,
  `*`, ids `__proto__`/`constructor`/uppercase UUID, a node type change, a missing dependency
  created, deletes, a deleted page-data file, a failed build (pending state), incomplete node
  changes (the full-listing fallback), a weird path replacing `/odd`, a build without pages.
  Added in review; it found two bugs (fixed):
  - node changes of several `nodes_begin..nodes_end` passes did not accumulate (each pass cleared
    the changed set), so the full-listing fallback after incomplete changes lost the first pass's
    changes and left their pages clean with stale output. `begin` now clears the changed set.
  - `deleted_paths` decided gone paths while a current page had a weird path whose output Rust
    cannot name (`/odd//` writes `odd/index.html`), so the output of a gone `/odd` was removed
    while a current page writes it. Now every gone path gets flag 4 then, and the shim decides
    with the copied paths.ts functions over the current pages.

## Left out / differences

- **Hash**: a local wyhash-style 64-bit hash, with 128 bits from two seeds, replaces xxh3. lg-hash
  had no xxh3 when this was written, and no registry dependency was added (the workspace Cargo.lock
  is shared). Use lg-hash's xxh3 once it exists.
- **Format bump**: `q`, `html` and the chunk names are new hash formats, so the existing
  `.cache/data/query-state*` and `html-state*` are not read. The first build after the switch is
  cold (a cache-version bump). `r` keeps today's sha1 prefix. Paths that need Node's `path.join`
  normalization or hit extname corner cases (`//`, `.`/`..` segments, `\`, `/a.html/`, `/.html`)
  are flagged WEIRD: they are always dirty and always rendered (conservative). Deleted WEIRD paths
  (and every deleted path while a current page is WEIRD) come back with flag 4; the shim's
  `deletedPaths()` decides those in JS.
- **Type mask**: types from ordinal 62 on share one bit. That is conservative: a page depending on
  one of them is dirty when any of them changes.
- **Not done in Rust**: `nodeDigest`, `contextJson`, and the worker-side `htmlDigest` skip check.
  The main thread decides unchanged HTML before dispatch, so workers do not need it. The record
  batch has no htmlDigest field: Rust computes it from `r`.
- **Record batch**: connection types cross as strings, not type ordinals, so the workers need no
  type table.
- **"dirs" manifest blind spot**: a single file deleted inside an existing page directory is not
  found. `"stat"` (the default without a sentinel) and `"listing"` find it.
- **Lifecycle not covered**: `generation`/`restoredGeneration` matching, `takeMaterializedChanges`
  (later SitePage node changes can be applied with `applyNodeChanges` after classify), the
  "other layout" HTML state merge of state.ts, and lg-node-index ordinals for dependencies (the
  standalone private id table is used).
- **Not integrated**: nothing here is wired into packages/little-gatsby (integration behind
  `LITTLE_GATSBY_WASM=1` is a follow-up).
- **Load copies**: after the image is copied into the Vecs, the linear memory keeps about 2x the
  state committed until later allocations reuse the hole. A zero-copy view of the image would avoid
  that.
