// Memory probe of bench/node-index.mjs, run in a fresh process per measurement (node --expose-gc
// bench/node-index-mem.mjs <ts|wasm> <ingest|load> <posts> <dir>): a heap delta taken in the
// bench's own main thread also counts (or frees) whatever the earlier metrics left behind, which
// gave negative deltas at 400k. Prints one JSON line: heapDelta (after gc), rssDelta, and for
// WASM the instance's bytes in use and committed linear memory.
//   ingest: a store fed a node stream nothing else keeps (TS: LogFileDataStore + the reducer
//           bookkeeping the index replaces: recordNodeChange, nodesTouched; WASM: WasmLogStore)
//   load:   the persisted index of `dir` loaded as the writer (main thread: digests and owners)
import { gc, heapUsed, procMemory, lg } from "./lib.mjs"
import { apiNodeStream } from "./node-index-data.mjs"
import { WasmLogStore } from "../src/node-index-store.mjs"
import { compile } from "../src/abi.mjs"

const [kind, mode, postsArg, dir] = process.argv.slice(2)
const posts = Number(postsArg)
const { LogFileDataStore } = await import(lg("node/datastore/logfile/index.js"))
const { recordNodeChange, resetNodeChanges } = await import(lg("node/redux/node-changes.js"))
// (compiled before the baseline: code, not index memory)
const module = kind === "wasm" ? compile("lg-node-index") : undefined
// (a warm-up of the codec and node generation, then dropped)
for await (const node of apiNodeStream(50)) void node
resetNodeChanges()
gc()

const h0 = heapUsed()
const r0 = procMemory().rss
let keep
const out = {}
if (mode === "ingest") {
  if (kind === "ts") {
    const ds = new LogFileDataStore({ dir })
    const touched = new Set()
    for await (const node of apiNodeStream(posts)) {
      const previousType = ds.getNodeType(node.id)
      ds.setNode(node)
      recordNodeChange(node, previousType)
      touched.add(node.id)
    }
    await ds.ready()
    keep = { ds, touched }
  } else {
    const ws = new WasmLogStore({ dir, module })
    for await (const node of apiNodeStream(posts)) ws.setNode(node)
    ws.flush()
    keep = { ws }
  }
} else if (kind === "ts") {
  const ds = new LogFileDataStore({ dir })
  if (!(await ds.load())) throw new Error(`nothing loaded from ${dir}`)
  keep = { ds }
} else {
  const ws = new WasmLogStore({ dir, module })
  if (!ws.load({ verify: false })) throw new Error(`nothing loaded from ${dir}`)
  keep = { ws }
}
out.heapDelta = heapUsed() - h0
out.rssDelta = procMemory().rss - r0
if (keep.ws) {
  out.wasmInUse = keep.ws.idx.bytesInUse()
  out.wasmCommitted = keep.ws.idx.bytesCommitted()
  out.nodes = keep.ws.idx.countNodes()
  keep.ws.close()
} else {
  out.nodes = keep.ds.countNodes()
  keep.ds.close()
}
process.stdout.write(JSON.stringify(out) + "\n")
