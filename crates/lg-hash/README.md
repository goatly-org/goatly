# lg-hash

Part of the Rust/WASM spike. This crate holds the public hashes of little-gatsby, which must
stay bit-identical, and the reference XXH3 for the spike's internal digests.

| function                                                                      | replaces                                                  | public?                            |
| ----------------------------------------------------------------------------- | --------------------------------------------------------- | ---------------------------------- |
| `create_node_id` / `uuidv5` (SHA-1, RFC 4122 v5)                              | `utils/create-node-id.ts` (`createNodeId`, `uuidv5`)      | yes: node ids                      |
| `partition_hash_utf16` (FNV-1a over UTF-16 units, then the murmur3 finalizer) | `utils/partition-hash.ts`                                 | on-disk partition layout           |
| `murmur2` (Gatsby's MurmurHash2, `charCodeAt & 0xff`)                         | `utils/murmurhash.ts`                                     | yes: `staticQueryHashes`           |
| `sha1::sha1_16hex`                                                            | `build/incremental.ts` `hashString`                       | internal, kept only for comparison |
| `xxh3::xxh3_64` / `xxh3::xxh3_128` (xxHash v0.8, seed 0, default secret)      | proposed internal q/html/node digests and image checksums | internal                           |

The crate has no runtime dependencies. SHA-1 and XXH3 are hand-written. `src/xxh3.rs` is one
self-contained file, so other crates can copy it in instead of depending on this crate.
`xxhash-rust` is a dev-dependency only, used as the reference in the tests, so it is not linked
into the .wasm. The release .wasm is 44 KB.

## ABI (wasm32-unknown-unknown, raw `extern "C"`, see `src/ffi.rs`)

Every crate gets the lg-abi exports: `lg_scratch_in/out` (1 MiB each), `lg_alloc/lg_free` and
`lg_bytes_in_use/committed`. This crate adds:

| export                                                | input                                               | output                                                                                       |
| ----------------------------------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `hash_ns_name(ptr,len) -> slot`                       | namespace string as utf8                            | registers `v5(namespace, SEED)` and remembers whether it was `""`                            |
| `hash_ns_uuid(ptr) -> slot`                           | 16 raw bytes                                        | a namespace slot for plain `uuidv5`                                                          |
| `hash_create_node_id(slot,ptr,len)`                   | name as utf8                                        | 36 latin1 bytes at `scratch_out`; applies the `""`/`""` special case of create-node-id.ts:68 |
| `hash_create_node_id_batch(slot) -> count`            | `scratch_in` = `[u32 count]([u32 len][utf8])*`      | `36*count` bytes at `scratch_out`                                                            |
| `hash_uuidv5(slot,ptr,len)`                           | name as utf8                                        | 36 bytes at `scratch_out`                                                                    |
| `hash_partition_utf16(ptr,units) -> u32`              | u16 code units; the parts are joined by a 0 unit    | the hash                                                                                     |
| `hash_partition_batch() -> count`                     | `[u32 count]([u32 units][u16*units, padded to 4])*` | u32 per key at `scratch_out`                                                                 |
| `hash_murmur2(ptr,len,seed) -> u32`                   | bytes, one per UTF-16 unit (`& 0xff`)               | the hash                                                                                     |
| `hash_xxh3_64(ptr,len)`                               | bytes                                               | u64 LE at `[0..8]`, 16 hex chars at `[8..24]`                                                |
| `hash_xxh3_128(ptr,len)`                              | bytes                                               | lo, hi as u64 LE at `[0..16]`, 32 canonical hex chars at `[16..48]`                          |
| `hash_xxh3_64_batch() -> count`                       | packed strings                                      | u64 LE each                                                                                  |
| `hash_sha1_16hex(ptr,len)`, `hash_sha1_16hex_batch()` | bytes / packed strings                              | 16 hex bytes each                                                                            |

Joining the parts with a 0 unit is exact. Between parts, the TS code does `h = imul(h, prime)`,
which is the same as hashing a 0 unit, because `h ^ 0 === h`.

The JS shim is `packages/little-gatsby-wasm/src/hash.mjs`:

- **API.** `class Hasher { createNodeId, createNodeIds, uuidv5, partitionHash, partitionHashes, murmurhash, hashString, xxh3_64Hex, xxh3_128Hex, xxh3_64Bytes, xxh3_128BytesHex }`.
  It also exports drop-in functions: `createNodeIdWasm`, `partitionHashWasm` and `murmurhashWasm`.
- **Memo.** `new Hasher({ memo: true })` keeps a `Map` per namespace.
- **Encoding.** Names are encoded with `TextEncoder.encodeInto` into `scratch_in`. Lone
  surrogates become U+FFFD, the same as `Buffer#write` in the TS code. Inputs larger than the
  scratch region go through an `lg_alloc` buffer.
- **Output.** Results are decoded with `Buffer#latin1Slice` on a Buffer view over the memory.
  That view is recreated whenever the memory has grown.

## Parity status

- `cargo test --release -p lg-hash --target-dir crates/target/lg-hash` passes 7 of 7 tests:
  - golden `createNodeId`, `partitionHash` and `murmurhash` values produced by the TS dist
    (empty names and namespaces, unicode, astral characters, names over 4 KB);
  - the RFC v5 example;
  - NIST SHA-1 vectors, plus every two-way split of incremental `update`;
  - XXH3-64/128 equal to `xxhash-rust` for every length 0..=4100 at two alignments, plus 2,000
    random lengths up to 65 KB.
- `node bench/hash-parity.mjs` (default `--count 1000000`) passes 3,738,196 checks with 0
  failures (after the review additions: batch over random/unicode/huge names and number ids,
  every lg_alloc path above the 1 MiB scratch, view refresh after memory growth, per-namespace
  memo, odd namespace types, invalid uuidv5 namespaces). It compares against the real dist modules:
  - `createNodeId`: about 1M names (API-shaped `Post-/Author-/Category-` plus random ASCII,
    2-byte, BMP, astral, lone-surrogate, empty and over-4 KB strings) across 7 namespaces,
    including `""`, a unicode namespace and a 300-char namespace. Also the memo variant, the
    batch path, number ids and the thrown errors.
  - `uuidv5` with two namespace UUIDs.
  - `partitionHash`: 1M strings with 1, 2 and 3 parts (including empty parts and zero parts),
    plus the batch path.
  - `murmurhash`: the query texts that `query/extract.ts` extracts from
    `examples/benchmark-api/src` (checked against the extracted `tag.hash`), plus 300k random
    strings with random seeds.
  - `hashString`: 200k strings, plus 5k API post JSON strings and 100 strings of about 60 KB.

## Smoke results (`node --expose-gc bench/hash.mjs --n 20000 --runs 1`; shared, noisy machine)

| metric                                                                      | TS      | WASM                                                      |
| --------------------------------------------------------------------------- | ------- | --------------------------------------------------------- |
| createNodeId, small profile (1 per post), per call                          | 659 ns  | 339 ns single, 389 ns batch                               |
| createNodeId, large pattern (~10 per post), per call                        | 458 ns  | 395 ns single, 373 ns batch                               |
| same, both with a JS memo                                                   | 95 ns   | 84 ns                                                     |
| partitionHash(uuid), per call                                               | 75 ns   | 165 ns single, 80-314 ns batch                            |
| result hash of 2 KB: TS sha1 `hashString` vs WASM xxh3-64 (with encodeInto) | 2.26 µs | 1.27 µs, of which 0.92 µs is encodeInto                   |
| result hash of 37 KB                                                        | 54 µs   | 42 µs, of which about 40 µs is encodeInto                 |
| WASM sha1 `hashString` (2 KB)                                               | 2.26 µs | 6.9 µs                                                    |
| murmurhash(query text)                                                      | 118 ns  | 173 ns                                                    |
| WASM instance memory                                                        | n/a     | 2.1 MB in use (the two scratch regions), 3.3 MB committed |

Review re-run at `--n 400000 --runs 1` (380,932 / 3,809,320 calls; still a shared machine):
createNodeId small 470 ns TS vs 439 ns single / 391 ns batch (1.07x / 1.20x); large 506 vs 415 /
377 ns; both memoized 144 vs 140 ns; partitionHash 62 vs 105 ns; result hash 2 KB 2.17 vs 1.17 µs
(0.98 µs encodeInto), 37 KB 52.6 vs 40.4 µs (36.1 µs encodeInto); murmurhash 130 vs 179 ns. The
20k single-call 1.94x did not reproduce at 400k (1.07x): treat the createNodeId gain as 0.03-0.3
µs per call. The bench completes the 400k scale in about 50 s with no growth beyond the 3.3 MB
committed (the 3.8M-name arrays live on the JS heap on both sides).

## Conclusions for the 100k/200k/400k API builds

- **createNodeId.** The API small profile makes about 1 call per post: 95k, 190k and 380k calls
  at 100k, 200k and 400k pages. WASM saves about 0.3 µs per call, so the total saving is
  **0.03 / 0.06 / 0.12 s**. That is below the noise of a 35-167 s cold build. A JS memo gives
  4-5x on repeated references (the large profile) on its own, so it is a JS-only fix.
- **partitionHash and murmurhash stay JS.** Copying the UTF-16 units into WASM costs as much as
  the whole JS hash, and V8 already JITs these loops to native `imul`.
- **Per-page result hashing stays in JS.** For a 2 KB result, xxh3 saves about 1 µs per page
  (0.4 s CPU at 400k, spread over 3 workers). For a 37 KB result, the `encodeInto` copy is about
  95% of the WASM time. The win only comes when the hashed bytes already live in WASM memory,
  for example page context in lg-incremental or slim rows in lg-columns. In those cases the
  other crates use their own copy of `xxh3.rs`.
- **SHA-1 in WASM is 3x slower than OpenSSL** (SHA-NI in `crypto.hash`). Moving public SHA-1
  hashing into WASM only pays when it saves a boundary crossing, for example a `createNodeId`
  done inside another crate's batch.
- **Memory is not a win, only a small fixed cost.** TS keeps 4 KB of hash buffers per thread;
  a Hasher commits 3.3 MB of linear memory per thread that loads it (about 13 MB for main + 3
  workers), and linear memory never shrinks (an input over 1 MiB grows it for the rest of the
  run). The memo costs about 95-104 B per distinct name on the JS heap, the same on both sides.

## Left out

- Seeded or custom-secret XXH3, the streaming XXH3 API, and a SIMD128 accumulate loop. A scalar
  loop is enough, because the boundary copy dominates.
- `createContentDigest` / `createNodeContentDigest`. These are a JS object walk plus md5, which
  is already OpenSSL (see `staysJs` in spike-plan.json).
- Integration behind `LITTLE_GATSBY_WASM=1`. Not wired into builds.
- The batch API takes a single namespace per call. Mixed-namespace batches are not implemented.
