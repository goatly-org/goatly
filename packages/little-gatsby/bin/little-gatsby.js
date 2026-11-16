#!/usr/bin/env node
import os from "node:os"
import v8 from "node:v8"
import { spawn } from "node:child_process"

/**
 * V8's default heap limit (about 2 GB, also for worker threads) is too small for sites with
 * 100k+ pages. Unless a limit was chosen (`--max-old-space-size` in NODE_OPTIONS or the node
 * arguments, or LITTLE_GATSBY_HEAP_LIMIT=<MB>|off), Node is restarted with a heap limit of 75% of
 * the available memory. Bun has no fixed heap limit.
 */
function heapLimitMb() {
  const setting = process.env.LITTLE_GATSBY_HEAP_LIMIT
  if (setting === "off" || process.env.LITTLE_GATSBY_RESPAWNED) return 0
  if (typeof process.versions.bun === "string") return 0
  const chosen = [...process.execArgv, ...(process.env.NODE_OPTIONS ?? "").split(/\s+/)].some(
    (arg) => arg.startsWith("--max-old-space-size") || arg.startsWith("--max_old_space_size"),
  )
  if (chosen) return 0
  if (setting && Number(setting) > 0) return Math.round(Number(setting))
  const constrained =
    typeof process.constrainedMemory === "function" ? process.constrainedMemory() : 0
  const memory = constrained > 0 ? Math.min(constrained, os.totalmem()) : os.totalmem()
  const target = Math.floor((memory / 1048576) * 0.75)
  const current = v8.getHeapStatistics().heap_size_limit / 1048576
  return target > current * 1.25 ? target : 0
}

const limit = heapLimitMb()
if (limit) {
  const child = spawn(
    process.execPath,
    [`--max-old-space-size=${limit}`, ...process.execArgv, ...process.argv.slice(1)],
    { stdio: "inherit", env: { ...process.env, LITTLE_GATSBY_RESPAWNED: "1" } },
  )
  // Ctrl+C reaches the whole process group (the child included): just wait for the child
  process.on("SIGINT", () => {})
  for (const signal of ["SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal))
  child.on("exit", (code, signal) => {
    if (signal) {
      process.removeAllListeners(signal)
      process.kill(process.pid, signal)
    } else process.exit(code ?? 1)
  })
} else {
  import("../dist/cli/index.js").then((m) => m.run(process.argv.slice(2)))
}
