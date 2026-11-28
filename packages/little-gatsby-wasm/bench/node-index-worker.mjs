// A query-worker stand-in for bench/node-index.mjs: loads the persisted index read-only, like a
// query worker does at startup (TS: LogFileDataStore.load(), readonly because !isMainThread; WASM:
// WasmLogStore.load() into its own instance, private memory), and reports time and memory.
import { parentPort, workerData } from "node:worker_threads"
import { performance } from "node:perf_hooks"
import { lg } from "./lib.mjs"

const { kind, dir, module } = workerData
const { LogFileDataStore } = await import(lg("node/datastore/logfile/index.js"))
const { WasmLogStore } = await import("../src/node-index-store.mjs")
const heap = () => {
  global.gc?.()
  global.gc?.()
  return process.memoryUsage().heapUsed
}

let store
parentPort.on("message", async (msg) => {
  if (msg === "load") {
    const h0 = heap()
    const t = performance.now()
    if (kind === "ts") {
      store = new LogFileDataStore({ dir })
      await store.load()
    } else {
      store = new WasmLogStore({ dir, module })
      store.load({ verify: false })
    }
    const ms = performance.now() - t
    const heapDelta = heap() - h0
    parentPort.postMessage({
      ms,
      heapDelta,
      wasmInUse: kind === "ts" ? 0 : store.idx.bytesInUse(),
      wasmCommitted: kind === "ts" ? 0 : store.idx.bytesCommitted(),
      count: kind === "ts" ? store.countNodes() : store.idx.countNodes(),
    })
  } else if (msg === "exit") {
    store?.close()
    process.exit(0)
  }
})
parentPort.postMessage("ready")
