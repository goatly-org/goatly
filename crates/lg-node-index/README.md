# lg-node-index

The compact node index of the logfile datastore, with the node bookkeeping around it and a
zero-parse index image plus an index log. It is part of the Rust/WASM spike (see
`packages/little-gatsby-wasm/spike-plan.json`, work item `lg-node-index`). It is not wired into
little-gatsby: `packages/little-gatsby/src` is unchanged.

## What it replaces

| TS (packages/little-gatsby/src/node/…)                                                                                                | here                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `datastore/logfile/index.ts` Maps `addresses`, `byType`, `parents`, `digests`, `owners`/`ownerNames`, `types`/`typeIndexes` (396-418) | `NodeIndex` rows + id table + per-type ordinal lists                                      |
| getNode locate, getNodeType/Parent/Digest/Owner, getNodeIdsByType, countNodes, getTypes                                               | `locate`, `ni_info`, `type_ordinals`, `ids_of_type`                                       |
| flush address bookkeeping (`addresses.set(id, at*65536+type)`)                                                                        | `set_locations` (seg, u64 offset, record size: no Float64 packing)                        |
| `index` snapshot (msgpack of ids/addresses/parents/digests/owners) and `readIndex`/`restore`                                          | `serialize_image` / `load_image`: raw sections, no per-entry parse                        |
| `index-log` frames (`appendLog`/`readLog`/`replay`, torn tail ignored)                                                                | `append_log_frame` / `replay_frames`: fixed 64 B entries, CRC-32 per frame                |
| `redux/node-changes.ts` nodeChanges + typeTicks                                                                                       | per-row `changed_gen` + `node_digest`, per-type `tick`; `mark()` / `changed_since(token)` |
| `state.nodesTouched` (reducers.ts:56,72)                                                                                              | row flag `TOUCHED`; `touch_batch`, `clear_touched`                                        |
| `bootstrap.ts` deleteStaleNodes, typed-store path (205-238)                                                                           | `stale(statefulOwnerMask, skipType)`                                                      |
| createNode's same-digest check (actions/index.ts:165)                                                                                 | `touch_batch` with digests: a bitset of the matches                                       |

## Design

- **Ordinals.** Each node, and each unknown parent id (a _placeholder_), gets a `u32` ordinal: its
  row index. Ordinals never change within a generation. A deleted node keeps its row (flag
  `DELETED`) and its id mapping, so a node that is created again gets its old ordinal back. That
  node still moves to the end of the insertion order, as it does with the JS Map.
- **Ids.** A canonical lowercase UUID (the `createNodeId` output) is stored as 16 binary bytes in
  `uuids`. Any other id is utf8 in an arena (`strs[i] = [off, len]`). JS sends ids as text, and
  Rust parses them. The parser uses a table: about 40 ns natively.
- **Row** (`repr(C)`, 64 B, no implicit padding): `off u64, node_digest u64, digest [u8;16],
  id u32, parent u32, len u32, changed_gen u32, type_pos u32, order_pos u32, ty u16, owner u16,
  seg u16, flags u16`.
  - `digest` holds the 16 bytes of a 32-char lowercase hex `contentDigest` (flag `DIGEST_HEX`).
    Any other digest string is stored in the arena (flag `DIGEST_STR`, exact round trip).
  - `flags`: LIVE, TOUCHED, DELETED, PLACEHOLDER, DIRTY (since the last persist), APPENDED,
    DIGEST_HEX/STR, HAS_LOC (else pending, not written yet), ID_STR.
  - The per-row `counter` of the spec was dropped: the TS store only keeps `maxCounter`, so a
    single `max_counter` is kept.
- **Slot table.** Open addressing with linear probing over `u32` (ordinal + 1), a power of two,
  load ≤ 0.75. The hash is in `src/hash.rs`: a word-wise multiply/rotate with the murmur3
  finalizer, using only native i64 multiplies. It replaces xxh3, whose 64×128 multiply becomes a
  libcall on wasm32; there are no crate dependencies. The table is part of the image, so a load
  needs no rehash.
- **Insertion order.** There is one global `order` list and one ordinal list per type. A delete
  writes a tombstone and records its position in the row (`order_pos`/`type_pos`), so it costs
  O(1). `seal()` compacts the tombstones; it runs at `serialize_image`.
- **`Col<T>`.** Each column is either `Own(Vec<T>)` or a view `Img(ptr, len)` into the loaded
  image buffer. A loaded index points its columns at the image sections. The first mutation of a
  column copies it (copy-on-write). Read-only query workers therefore never copy anything, and the
  writer copies only the columns it changes, with one memcpy each.
- **Node digest.** `node_digest` is the 64-bit hash of exactly the text that
  `build/incremental.ts nodeDigest` SHA-1s:
  `${contentDigest}|${parent ?? ""}|${children.join(",")}|${JSON.stringify(fields) ?? ""}`. This
  includes the literal `"undefined"` for a missing digest. Only the hash function differs, which
  is a cache-version bump. JS sends the fields' JSON text rather than a u64, so Rust does the
  hashing.
- **Stale walk.** This is `rootIdOf` exactly: follow the parent while it is a live node and not
  yet seen (cycles handled). A node is skipped when its root is touched, or when its owner or its
  root's owner is a stateful source plugin. Types are walked in type order and ids in insertion
  order, and SitePage's type is skipped.

### Image (`index.lgim`)

```
header 64 B: "LGIM", u32 version=1, u32 kind=1, u32 sections=9, u64 generation, u64 schemaHash,
             u64 checksum, u32 gen, u32 maxCounter, u32 live, u32 tick, u64 0
table:       9 × { u32 kind, u32 0, u64 offset, u64 length }
sections:    rows, uuids, strs, arena, slots, order, type ordinals (concatenated),
             type meta [off, len, live, tick], names (type + owner names: the only parsed part)
checksum   = hash64(bytes[40..], seed = hash64(bytes[0..32]))   (load(verify) checks it)
```

The JS side reads the file once (`fs.readSync`) into an `lg_alloc` buffer. `ni_load_image` then
takes ownership of that buffer, and the columns become views of it. The image is written to a
temporary file and renamed into place.

### Log (`index.lglog`)

One frame is written per persist after the image. A frame is a 32 B header (`"LGFR"`, count,
string bytes, CRC-32 computed with that field zeroed, base generation, maxCounter, frame bytes),
followed by 64 B entries and a string area. The entries come in this order: new type names, new
owner names, new ids in ordinal order (placeholders included), deletes, in-place updates, then
re-appends in insertion order. That is the order of `logEntriesSince`, so a replay reproduces the
same ordinals and the same order.

Replay stops at the first frame that is incomplete, fails its CRC, or belongs to another image
generation. It returns the number of bytes in the valid prefix. The writer truncates the file to
that length, which drops a torn tail.

## ABI (raw `extern "C"`, i32/f64 only; besides lg-abi's `lg_*`)

| export                                                                                               | in → out                                                                                                      |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `ni_reset()`                                                                                         |                                                                                                               |
| `ni_intern_type(len)` / `ni_intern_owner(len)`                                                       | name in scratch_in → index                                                                                    |
| `ni_put_batch(count)`                                                                                | NodeBatch in scratch_in → ordinals (u32 each) in scratch_out                                                  |
| `ni_set_locations(count)`                                                                            | 16 B entries `u32 ord, u32 len, u32 offLo, u16 offHi, u16 seg`                                                |
| `ni_touch_batch(count, touch)`                                                                       | `(u16+id, u16+digest \| 0xFFFF)*` → bitset in scratch_out, returns the number of matches                      |
| `ni_delete_batch(count)` / `ni_delete_ord(ord)`                                                      | `(u16+id)*`                                                                                                   |
| `ni_lookup(len)`                                                                                     | id → ordinal or 0xFFFFFFFF                                                                                    |
| `ni_locate(len)` / `ni_info(ord)`                                                                    | → 0 none, 1 written, 2 pending; scratch_out `ord, flags\|type<<16, owner\|seg<<16, parent, len, offLo, offHi` |
| `ni_locate_batch(count)`                                                                             | `(u16+id)*` → 16 B per id `ord, len (0 = pending/none), offLo, offHi\|seg<<16`                                |
| `ni_type_ordinals(ty)`                                                                               | → ptr to u32[], count in scratch_out[0]                                                                       |
| `ni_ids_of_type(ty)` / `ni_ids_of(ptr, count)`                                                       | → ptr to `u32 lens[count]` + text; scratch_out `count, bytes, ascii, textOff`                                 |
| `ni_id_of(ord)` / `ni_digest_of(ord)` / `ni_name(kind, i)`                                           | → text in scratch_out, length returned                                                                        |
| `ni_stale(maskLen, skipType)`                                                                        | stateful-owner mask in scratch_in → ptr to ordinals, count in scratch_out[0]                                  |
| `ni_clear_touched()`, `ni_mark()`, `ni_changed_since(token)`                                         | changes: 16 B `ord, u16 type, u16 flags, u64 nodeDigest`                                                      |
| `ni_serialize_image(schemaLo, schemaHi)`                                                             | → ptr, length in scratch_out[0]                                                                               |
| `ni_load_image(ptr, len, verify)`                                                                    | takes the lg_alloc buffer over; returns 1 when loaded                                                         |
| `ni_append_log_frame()` / `ni_replay_frames(ptr, len)`                                               | frame → ptr/len; replay → valid prefix bytes, frames in scratch_out[0]                                        |
| `ni_type_tick/type_live/type_count/owner_count/live/rows/max_counter/generation/heap_bytes/free_out` |                                                                                                               |

Output buffers belong to the instance and stay valid until the next call that produces one.

JS shims:

- `packages/little-gatsby-wasm/src/node-index.mjs`, `WasmNodeIndex`. It buffers puts (1,000 per
  crossing) and caches the `getNodeIdsByType` string[] per type and tick. It also provides
  `persistImage`/`loadImage`, `appendLogFrame`/`replayLog`, `staleIds`, `changedSince`, and
  `touch`/`digestEquals`.
- `src/node-index-store.mjs`, `WasmLogStore`. This is a minimal writer for the parity check and
  the bench. It writes records exactly as LogFileDataStore does: the same codec setup, `writeRecord`
  layout, flush order and write-buffer chunking. Its data files are byte-identical to the TS
  store's.

## Parity status

- **Native** (`cargo test --release -p lg-node-index --target-dir crates/target/lg-node-index`):
  10 parity tests and 2 unit tests pass (incl. `type_view_order_like_by_type`: getTypes/stale
  order follows byType's key order, also after an image load).
  - Random setNode/deleteNode/retype/flush streams (5 seeds × 20k ops) checked against a
    transcription of the TS Map semantics: insertion order, getNodeIdsByType order, type, parent,
    digest, owner and location.
  - Stale nodes checked against a transcription of deleteStaleNodes, with parent cycles and
    stateful owners.
  - Digest compare and touch; changed_since and type ticks; the node digest text; a deleted and
    re-created node.
  - Image round trip, including copy-on-write mutation after load and rejection of a corrupt or
    short image.
  - Log frames: full replay, 60 random torn cuts (each gives exactly the state of the complete
    frames before the cut), a flipped byte, a foreign generation, and frames continuing after a
    replay.
- **Against the real TS store** (`node --expose-gc packages/little-gatsby-wasm/bench/node-index-parity.mjs --n 20000`):
  29 of 29 checks pass on 21,234 API-shaped nodes. The data includes Post, Author, Category,
  5% PostMeta children with a parent, orphans with unknown parents, a utf8 id "Site", and
  three owners.
  - Ingest, after changes (1% edits, 0.5% deletes, a retype, a re-create), from the image, and
    after image + 3 log frames compared to a fresh `LogFileDataStore.load()`: getTypes,
    countNodes, getNodeIdsByType order, and getNodeType/Parent/Digest of every id plus unknown
    ids.
  - `locate()` equals LogFileDataStore's record offset (`inspect().record`) and size for every
    id. The record bytes in both data files are identical, and decoded nodes are equal.
  - The digest compare matches.
  - `changedSince` equals `takeNodeChanges()`: the same ids, deleted vs type.
  - The stale set equals a verbatim copy of deleteStaleNodes over the real store, both with no
    stateful owners and with the child owner stateful.
  - Torn log tails at 45 cut points: each load equals the state after the last complete frame,
    and the file is truncated to it.

## Review fixes (adversarial review)

- **getTypes / stale order**: LogFileDataStore's `getTypes()` is the byType Map key order (a type
  joins at its first node, keeps its place when emptied; after `load()` it is rebuilt from the
  first live node of each type). The index used intern order, which differed after a reload when
  a type had been emptied and refilled, changing getTypes() and the deleteStaleNodes order. Now
  `NodeIndex.view` models it (`ni_view_count`/`ni_view_type`; rebuilt in `load_image`).
- **Detached views (crash)**: `deleteIds`, `setLocations` and `clearTouched` on an index loaded
  from an image copy columns (copy-on-write) and can grow the memory; the shim did not refresh
  its views, so the next put threw `TypeError: ... detached ArrayBuffer` (the writer after a warm
  load). Fixed; covered by the parity check "writer after loading the image".
- **digestEquals(id, undefined)** returned true for any stored digest (null meant "any digest" on
  the ABI). It is now exactly `getNodeDigest(id) === digest` of an existing node ("" and
  non-strings never match).
- **Nodes larger than the 1 MiB scratch** (e.g. more than ~25k children, or large `fields`)
  threw a RangeError, and more than 65,535 children overflowed a u16 count. Such a node is now
  packed into its own lg_alloc buffer (`ni_put_batch_at`), and flag 4 carries a u32 child count.
- **Bench**: memory deltas are taken in a fresh process per side (`bench/node-index-mem.mjs`; the
  in-process deltas were negative at 400k), WASM memory is also reported as committed linear
  memory, the encode+write baseline gets a full-size warm-up and is measured before and after
  the WASM runs (one cold run gave negative index work at 400k), and the stale pass trims the TS
  NodeCache and warms both sides up.

## Left out / simplifications

- **Not wired into LogFileDataStore.** That would happen behind `LITTLE_GATSBY_WASM=1` as a
  follow-up. `WasmLogStore` is a test and bench harness, not a DataStore. It has no
  getNodeForUpdate working copies, no node cache, no compaction and no segmented layout.
- **Segmented layout and compaction address rewrite** (index.ts 786-906) are not covered. The
  `seg` field and the u48 offsets are in the row and the ABI, but nothing writes segments yet.
- **Shared-memory attach** (wasm32-wasip1-threads, the lg-runtime gate) is not built for this
  crate. Each worker loads its own copy of the image. Zero-parse makes that cheap, but the bytes
  are multiplied by the number of threads.
- **`ownersIncomplete` migration** of old TS indexes is not ported. Images are a new format, so
  existing `.cache` directories are invalidated once.
- **Placeholder and deleted rows** keep their row, id and arena bytes for good: images are
  written as they are, so nothing compacts them across generations either (nor superseded
  non-hex digest strings in the arena). Stable-id sources (the API benchmark) do not grow; a
  source that mints new ids every build grows the index by about 80-100 B per dead id per
  build until a compaction (renumbering ordinals at image time) exists.
- **`counter`** is kept only as `max_counter`. `fieldsHash` is computed in Rust from the JSON
  text JS sends; it is not sent as a u64.
- **Panics.** lg-abi declares no `host_panic` import, so a panic is a wasm trap
  (`RuntimeError: unreachable`). Image load validates the header and section bounds plus the
  checksum, so a bad index makes Rust trap rather than read out of bounds. Under `verify=false`
  it still traps safely.
