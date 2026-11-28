// Preload (NODE_OPTIONS="--import <this file>") used by pss-timeline.mjs. It runs in the main thread
// and in every worker thread of the build (worker threads inherit NODE_OPTIONS preloads) and, when
// LG_PROBE_DIR is set:
//  - appends v8.getHeapStatistics() of its own isolate every LG_PROBE_MS (default 250) ms to
//    <dir>/heap-<pid>-<threadId>.jsonl (one JSON line per sample, ts = Date.now())
//  - writes a heap snapshot of its own isolate (v8.writeHeapSnapshot) when the file
//    <dir>/snap-<pid>-<threadId> appears (pss-timeline.mjs creates it), then <that>.done
// The build's source is not touched; the timers are unref()'d so they never keep a thread alive.
import fs from "node:fs"
import v8 from "node:v8"
import { threadId, isMainThread } from "node:worker_threads"

const dir = process.env.LG_PROBE_DIR
if (dir) start()

function start() {
  const file = `${dir}/heap-${process.pid}-${threadId}.jsonl`
  const trigger = `${dir}/snap-${process.pid}-${threadId}`
  const tick = () => {
    const h = v8.getHeapStatistics()
    let line = JSON.stringify({
      ts: Date.now(),
      pid: process.pid,
      tid: threadId,
      main: isMainThread,
      used: h.used_heap_size,
      total: h.total_heap_size,
      limit: h.heap_size_limit,
      ext: h.external_memory,
      malloced: h.malloced_memory,
      ...(isMainThread ? { ab: process.memoryUsage().arrayBuffers } : {}),
    })
    try {
      fs.appendFileSync(file, line + "\n")
      if (fs.existsSync(trigger)) {
        fs.unlinkSync(trigger)
        const t = Date.now()
        const path = v8.writeHeapSnapshot(
          `${dir}/snap-${process.pid}-${threadId}-${t}.heapsnapshot`,
        )
        fs.writeFileSync(`${trigger}.done`, JSON.stringify({ path, start: t, end: Date.now() }))
      }
    } catch {}
  }
  setInterval(tick, Number(process.env.LG_PROBE_MS ?? 250)).unref()
  tick()
}
