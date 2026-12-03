#!/usr/bin/env node
import os from "node:os"
import v8 from "node:v8"
import { spawn } from "node:child_process"

// More threads for file operations than libuv's 4 (read when its pool is first used, and
// inherited by the restarted process below): they let a build's file writes overlap on a
// filesystem that is slow to write to (src/node/build/page-files.ts). 16 per CPU, 32 to 128.
if (!process.env.UV_THREADPOOL_SIZE) {
  const cpus = os.availableParallelism?.() ?? os.cpus().length
  process.env.UV_THREADPOOL_SIZE = String(Math.min(128, Math.max(32, 16 * cpus)))
}

/** the heap limit Node gives every thread when nobody chose one (worker threads too) */
const nodeHeapMb = v8.getHeapStatistics().heap_size_limit / 1048576

/**
 * V8's default heap limit (about 2 GB, 4 GB with 15 GB of memory or more) is too small for the main
 * thread of sites with 100k+ pages. Unless a limit was chosen (`--max-old-space-size` in
 * NODE_OPTIONS or the node arguments, or GOATLY_HEAP_LIMIT=<MB>|off), Node is restarted with a
 * heap limit of 75% of the available memory. Worker threads get their limits from the build
 * (src/node/utils/memory.ts): it is told Node's default (GOATLY_NODE_HEAP_MB), which the
 * restarted process can no longer see. Bun has no fixed heap limit.
 */
function heapLimitMb() {
  const setting = process.env.GOATLY_HEAP_LIMIT
  if (setting === "off" || process.env.GOATLY_RESPAWNED) return 0
  if (typeof process.versions.bun === "string") return 0
  // (as V8 accepts it: `-` or `_` between the words, a share of the memory with `-percentage`, and
  // NODE_OPTIONS may double-quote it – the same check as src/node/utils/memory.ts)
  const chosen = [...process.execArgv, ...(process.env.NODE_OPTIONS ?? "").split(/\s+/)].some(
    (arg) => /^"?--max[-_]old[-_]space[-_]size([-_]percentage)?=/.test(arg),
  )
  if (chosen) return 0
  if (setting && Number(setting) > 0) return Math.round(Number(setting))
  const constrained =
    typeof process.constrainedMemory === "function" ? process.constrainedMemory() : 0
  const memory = constrained > 0 ? Math.min(constrained, os.totalmem()) : os.totalmem()
  const target = Math.floor((memory / 1048576) * 0.75)
  return target > nodeHeapMb * 1.25 ? target : 0
}

const limit = heapLimitMb()
if (limit) {
  // Windows can't deliver signals to another process (kill() terminates it there): the child gets
  // an IPC channel to send them as messages (see src/cli/index.ts), and when this process ends
  // without stopping it (terminated), the channel closes and develop stops like on SIGTERM. A
  // parent of this process with an IPC channel gets its messages forwarded on every platform.
  const ipc = process.platform === "win32" || Boolean(process.send)
  const child = spawn(
    process.execPath,
    [`--max-old-space-size=${limit}`, ...process.execArgv, ...process.argv.slice(1)],
    {
      stdio: ipc ? ["inherit", "inherit", "inherit", "ipc"] : "inherit",
      env: {
        ...process.env,
        GOATLY_RESPAWNED: "1",
        GOATLY_NODE_HEAP_MB: String(Math.round(nodeHeapMb)),
      },
    },
  )
  // Ctrl+C reaches the whole process group (the child included): just wait for the child
  process.on("SIGINT", () => {})
  const forward = (signal) =>
    process.platform === "win32"
      ? child.connected && child.send({ type: "goatly:signal", signal }, () => {})
      : child.kill(signal)
  for (const signal of ["SIGTERM", "SIGHUP"]) process.on(signal, () => forward(signal))
  if (process.send) {
    process.on("message", (message) => child.connected && child.send(message, () => {}))
    process.on("disconnect", () => child.connected && child.disconnect())
  }
  child.on("exit", (code, signal) => {
    // V8 aborts the whole process when one allocation doesn't fit into a heap (no recovery possible).
    // Windows has no signals: Node's abort there exits with code 134 (as abort() is reported on POSIX)
    if (signal === "SIGABRT" || (process.platform === "win32" && code === 134))
      console.error(
        '\nThe build was aborted. If the output above says "JavaScript heap out of memory", a thread' +
          " ran out of memory: GOATLY_HEAP_LIMIT=<MB> raises the heap limit of the main" +
          " thread, GOATLY_WORKER_HEAP_MB=<MB> the one of worker threads. If the machine" +
          " itself ran out of memory (other processes use it, too), raising them doesn't help:" +
          " GOATLY_MEMORY_RESERVE_MB=<MB> keeps more of it free.",
      )
    // (the kernel's out-of-memory killer, usually)
    if (signal === "SIGKILL")
      console.error(
        "\nThe build was killed – most likely by the kernel because the machine (or container) ran" +
          " out of memory. Query workers follow the free memory, but memory other processes take" +
          " faster than they can give it back still runs out: GOATLY_MEMORY_RESERVE_MB=<MB>" +
          " keeps more of it free, fewer workers (`renderWorkers`) need less.",
      )
    if (signal) {
      process.removeAllListeners(signal)
      process.kill(process.pid, signal)
    } else process.exit(code ?? 1)
  })
} else {
  import("../dist/cli/index.js").then((m) => m.run(process.argv.slice(2)))
}
