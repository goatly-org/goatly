// Vitest's global setup (globalSetup in vitest.config.ts): runs once in Vitest's process, before
// it starts the workers that run the test files.
//
// It gives the run a compile cache of Node (NODE_COMPILE_CACHE): the test workers inherit it, and
// so do the processes that the tests start, which is where it counts. The tests run hundreds of
// builds, each in two or three Node processes with worker threads, and every one of them loads
// and compiles the same modules again (goatly's build, Vite, GraphQL, React): about a third of
// the JavaScript time of a small build, most of which the cache saves from the second build on.
//
// The cache is new for every run, in the temp directory, and removed after it: one that is kept
// would grow with every run, by the modules of the sites that the tests create in temp
// directories (whose paths differ each time). Bun ignores the variable.
//
// Node only: no dependencies.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export default function setup() {
  // a cache that was chosen by hand is used (and kept), and so is the choice of none
  if (process.env.NODE_COMPILE_CACHE || process.env.NODE_DISABLE_COMPILE_CACHE) return
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-test-compile-cache-"))
  process.env.NODE_COMPILE_CACHE = dir
  return () => {
    delete process.env.NODE_COMPILE_CACHE
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // (Windows: a process that just exited may still hold a file. A temp directory that stays
      // doesn't change a test's result)
    }
  }
}
