import fs from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import {
  FS_SPECIFIER,
  PROCESS_SPECIFIER,
  importsOf,
  indirectFs,
  stripComments,
} from "./guard-helpers"

// a static scan of the Node side of the live panel (src/**/*.ts, not the panel in src/client nor the
// offline tools in src/offline, which open their own read-only store): the inspector must not
// disturb the live store (no second store instance, no store files opened, no flushing reads, no
// writes) and must not load DevTools or little-gatsby at runtime (they are the host's)

const src = path.resolve(import.meta.dirname, "../src")

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory())
      return file === path.join(src, "client") || file === path.join(src, "offline")
        ? []
        : sources(file)
    return /\.tsx?$/.test(entry.name) ? [file] : []
  })
}

const FORBIDDEN_METHODS = [
  "getNodes",
  "getNodesByType",
  "iterateNodes",
  "iterateNodesByType",
  "ready",
  "getNodeForUpdate",
  "peekNode",
  // (private, reachable through a cast)
  "pendingNode",
  "encodeWork",
  "flush",
  "compact",
  "setNode",
  "deleteNode",
  "clear",
  "load",
  "persist",
  "close",
  "trimCache",
]
/** fs functions that don't open files */
const ALLOWED_FS = new Set(["readdirSync", "statSync", "Stats"])
const HOST_PACKAGES = /^(@vitejs\/devtools[\w-]*|devframe|@devframes\/|little-gatsby|gatsby)(\/|$)/

function violations(source: string): string[] {
  const code = stripComments(source)
  const found: string[] = []
  const lineOf = (index: number) => code.slice(0, index).split("\n").length
  const report = (index: number, what: string) => found.push(`${lineOf(index)}: ${what}`)
  for (const m of code.matchAll(/\bnew\s+(?:[\w$]+\s*\??\.\s*)*LogFileDataStore\b/g))
    report(m.index, "new LogFileDataStore")
  for (const m of code.matchAll(/\bas\s+any\b/g)) report(m.index, "as any")
  // (also optional calls: `store.persist?.()`)
  for (const m of code.matchAll(/\.\s*(\w+)\s*(?:\?\.)?\s*(?:<[^>()]*>)?\s*\(/g))
    if (FORBIDDEN_METHODS.includes(m[1]!)) report(m.index, `.${m[1]}()`)
  for (const m of code.matchAll(/\[\s*["'`](\w+)["'`]\s*\]/g))
    if (FORBIDDEN_METHODS.includes(m[1]!) || m[1] === "getNodesByIds")
      report(m.index, `["${m[1]}"]`)
  // values: the logfile store's through `inspect().value()` (a pending working copy is not
  // encoded), other stores' without filling the node cache: getNodesByIds only with
  // { cache: false }, in a function that tries `inspect()` and `.value` first
  for (const m of code.matchAll(/\.getNodesByIds\s*(?:\?\.)?\s*(?:<[^>()]*>)?\s*\(([^)]*)\)/g)) {
    if (!/cache:\s*false/.test(m[1]!)) report(m.index, "getNodesByIds without { cache: false }")
    // (from the enclosing function declaration)
    const start = Math.max(
      0,
      ...[...code.slice(0, m.index).matchAll(/\bfunction\b\s*\w*\s*\(/g)].map((f) => f.index),
    )
    const before = code.slice(start, m.index)
    if (!/\binspect\b[\s\S]*\.value\b/.test(before))
      report(m.index, "getNodesByIds without trying inspect().value first")
  }
  // files: listing the store directory only, through `import fs from "node:fs"` as fs.member
  for (const m of code.matchAll(/(?<![\w$.])fs\s*\.\s*(\w+)/g))
    if (!ALLOWED_FS.has(m[1]!)) report(m.index, `fs.${m[1]}`)
  for (const { index, typeOnly, names, specifier, reexport } of importsOf(code)) {
    const what = `${reexport ? "export" : "import"} ${names} from "${specifier}"`
    if (FS_SPECIFIER.test(specifier) && (specifier !== "node:fs" || names !== "fs" || reexport))
      report(index, what)
    if (PROCESS_SPECIFIER.test(specifier)) report(index, what)
    if (HOST_PACKAGES.test(specifier) && !typeOnly) report(index, `runtime ${what}`)
  }
  for (const { index, what } of indirectFs(code)) report(index, what)
  for (const m of code.matchAll(/\b(?:import|require)\s*\(/g))
    report(m.index, "dynamic import or require")
  return found
}

describe("guard: the Node side never disturbs the live store", () => {
  const files = sources(src)
  it.each(files.map((f) => [path.relative(src, f), f]))(
    "%s has no forbidden calls or imports",
    (_, file) => {
      expect(violations(fs.readFileSync(file, "utf8"))).toEqual([])
    },
  )

  // (each line appended to handlers.ts: a way around the rules above)
  it.each([
    'import { openSync } from "fs"',
    'import fsp from "node:fs/promises"',
    "const { openSync } = fs",
    'fs["openSync"](f, "r+")',
    'process.getBuiltinModule("fs")',
    'import { createRequire } from "node:module"',
    'import { fork } from "node:child_process"',
    "new core.LogFileDataStore({ dir })",
    'export { createDevServer } from "devframe/adapters/dev"',
    'import "node:fs"',
  ])("finds what it guards against: %s", (line) => {
    const source = fs.readFileSync(path.join(src, "handlers.ts"), "utf8")
    expect(violations(source)).toEqual([])
    expect(violations(`${source}\n${line}\n`)).not.toEqual([])
  })
})
