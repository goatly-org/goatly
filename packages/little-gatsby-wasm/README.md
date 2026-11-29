# little-gatsby-wasm

The Rust/WebAssembly side of [little-gatsby](../little-gatsby)'s page queries: `lg-data.wasm`, a
node store sealed in one shared `WebAssembly.Memory` that runs batches of lowered page queries, and
the JavaScript loader that knows its ABI.

little-gatsby depends on this package and uses it for every build; you don't call it yourself. Page
queries run in WASM in the query workers and in the main thread, and in JS where WASM can't run
them. Why, and what it does not cover: [docs/architecture-wasm-data.md](../../docs/architecture-wasm-data.md).

## Contents

| Path                     | What                                                                                                                                                                                                           |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `crate/`                 | The Rust crate `lg-data` (store, msgpackr decoder, plan executor, JSON); its ABI is in `crate/README.md`                                                                                                       |
| `src/runtime.ts`         | Instantiation on the shared memory, the host (the segment table and its descriptors, ingest, seal, a stack and TLS block per worker), `attachData` for a worker thread, `runBatch` (in any thread), `lg_pread` |
| `src/plan.ts`            | The plan IR's types and `projectionOf` (which fields each type's plans read)                                                                                                                                   |
| `scripts/build-wasm.mjs` | Compiles the crate for `wasm32-wasip1-threads` to `dist/lg-data.wasm`                                                                                                                                          |
| `types/index.d.ts`       | The types of the package                                                                                                                                                                                       |

It does not depend on little-gatsby. little-gatsby lowers its GraphQL documents to plans
(`src/node/wasm-data/lower.ts` there), reads the logfile datastore's image and runs the pages.

## API

```ts
import { attachData, createDataHost, loadDataModule } from "little-gatsby-wasm"

// main thread: one shared memory, the store built from the logfile datastore's files: each holds
// the record offsets [base, base + length), sorted by base (one data file: { base: 0, ... })
const host = createDataHost({ module: loadDataModule()!, segments: [{ base, length, path }] })
const { planIds } = host.build({ types, structures, plans })
host.runBatch([{ planId: planIds[0], vars: JSON.stringify({ id }) }]) // → [{ status, data, n, c }]

// a worker thread: the same memory with a stack and TLS block of its own
const data = attachData(host.workerData()) // (sent to the worker as workerData)
data.runBatch(pages)
data.detach() // before it exits; the main thread then calls host.releaseWorker(wd)
```

`createDataHost` opens every file read-only right away and keeps it open until `host.close()`;
workers read through the same descriptors (`workerData()` carries them). A file deleted after the
host was created (a compaction of the partitioned datastore) is still read through its descriptor
on Linux and macOS, and on Windows: libuv opens files with `FILE_SHARE_DELETE`, so the delete
succeeds and the open handle keeps reading. On NTFS with Windows 10 1809+ or 11 (Node 22.22 / 24.11
delete with POSIX semantics there) the name also goes at once, as on Linux; on FAT/exFAT, and
possibly ReFS and network shares, it stays "delete pending" until the host closes the file. Reads
from the main thread and the workers share one descriptor per file; on Windows such positional reads
are serialized per handle (correct, possibly slower with many workers). `dataPath` instead of
`segments` reads one file at its offsets, unbounded.
A read never crosses a segment: `lg_pread` is short at a segment's end, and the crate stops there.
When `createDataHost` throws (a missing file, a module that does not match the loader, a refused
memory reservation), it has closed the descriptors it opened. Addresses from the module are taken
as unsigned 32-bit numbers, so buffers at 2 GiB and above of the 4 GiB memory work too.

A result with `status: 0` carries the bytes `JSON.stringify` writes for the query's `data` and the
page's dependencies as little-gatsby records them. A page with `status: 1` (a fallback, `reason`
says why) runs in JS.

## Build

```bash
pnpm --filter little-gatsby-wasm build   # tsdown (the loader), then cargo (dist/lg-data.wasm)
pnpm --filter little-gatsby-wasm test:crate
```

The module is built in CI and when the package is published, and is not committed. Building it
needs Rust and its `wasm32-wasip1-threads` target (`rustup target add wasm32-wasip1-threads`).
Without them `pnpm build` warns and skips it (in CI, with `CI=true` or
`LITTLE_GATSBY_WASM_REQUIRED=1`, it fails), and little-gatsby runs every page query in JS with one
warning. `prepack` refuses to pack the package without the module.

It is published together with little-gatsby, at the matching version: see
[Publishing](../../CONTRIBUTING.md#publishing).
