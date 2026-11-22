import fs from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { stripComments } from "./guard-helpers"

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

/** an import of src/offline (static, dynamic or a re-export) */
const OFFLINE_IMPORT = /(?:from|import)\s*\(?\s*["'](?:\.\.?\/)+offline(?:\/|["'])/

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
  for (const m of code.matchAll(/\bnew\s+LogFileDataStore\b/g))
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
  // files: listing the store directory only
  for (const m of code.matchAll(/\bfs\s*\.\s*(\w+)/g))
    if (!ALLOWED_FS.has(m[1]!)) report(m.index, `fs.${m[1]}`)
  for (const m of code.matchAll(
    /^\s*import\s+(type\s+)?([^"'`]*?)\s*from\s*["'`]([^"'`]+)["'`]/gm,
  )) {
    const [, typeOnly, names, specifier] = m
    if (specifier!.startsWith("node:fs") && (specifier !== "node:fs" || names !== "fs"))
      report(m.index, `import ${names} from "${specifier}"`)
    const allTypes = typeOnly || /^\{(\s*type\s+\w+(\s+as\s+\w+)?\s*,?)*\s*\}$/.test(names!)
    if (HOST_PACKAGES.test(specifier!) && !allTypes)
      report(m.index, `runtime import of "${specifier}"`)
  }
  for (const m of code.matchAll(/^\s*import\s*["'`]([^"'`]+)["'`]/gm))
    if (HOST_PACKAGES.test(m[1]!) || m[1]!.startsWith("node:fs"))
      report(m.index, `import "${m[1]}"`)
  for (const m of code.matchAll(/\b(?:import|require)\s*\(/g))
    report(m.index, "dynamic import or require")
  for (const m of code.matchAll(/\bexport\s+(?!type\b)[^;\n]*\bfrom\s*["'`]([^"'`]+)["'`]/g))
    if (HOST_PACKAGES.test(m[1]!)) report(m.index, `runtime re-export of "${m[1]}"`)
  return found
}

describe("guard: the Node side never disturbs the live store", () => {
  const files = sources(src)

  it("scans the Node side", () => {
    const names = files.map((f) => path.relative(src, f)).sort()
    expect(names).toEqual(
      expect.arrayContaining(["devframe.ts", "handlers.ts", "index.ts", "show.ts"]),
    )
    expect(names.some((f) => f.startsWith("client") || f.startsWith("offline"))).toBe(false)
  })

  it("keeps the offline tools out of the live panel's modules and its client", () => {
    const all = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const file = path.join(dir, entry.name)
        if (entry.isDirectory()) return file === path.join(src, "offline") ? [] : all(file)
        return /\.tsx?$/.test(entry.name) ? [file] : []
      })
    const checked = all(src)
    expect(checked.some((f) => f.startsWith(path.join(src, "client")))).toBe(true)
    for (const file of checked)
      expect(stripComments(fs.readFileSync(file, "utf8")), path.relative(src, file)).not.toMatch(
        OFFLINE_IMPORT,
      )
    for (const line of [
      'import { x } from "./offline/open"',
      'export { x } from "../offline/queries"',
      'const m = await import("./offline/cli")',
      'import "../../offline/errors"',
    ])
      expect(line).toMatch(OFFLINE_IMPORT)
  })

  it.each(files.map((f) => [path.relative(src, f), f]))(
    "%s has no forbidden calls or imports",
    (_, file) => {
      expect(violations(fs.readFileSync(file, "utf8"))).toEqual([])
    },
  )

  it("finds what it guards against", () => {
    const bad = [
      "const ds = new LogFileDataStore({ dir })",
      "const x = store as any",
      "store.getNodes()",
      "store.getNodesByType('T')",
      "for (const n of store.iterateNodes()) {}",
      "store.iterateNodesByType('T')",
      "await store.ready()",
      "store.getNodeForUpdate(id)",
      "store.peekNode(id)",
      "store.setNode(node)",
      "store.deleteNode(node)",
      "store.clear()",
      "await store.load()",
      "await store.persist()",
      "store.close()",
      "store.trimCache()",
      'store["persist"]()',
      "store.getNodesByIds([id])",
      "store.persist?.()",
      "store.getNodes?.()",
      "await store.ready?.()",
      "store.clear?.()",
      "store?.close()",
      "store.getNodesByIds?.([id])",
      "store.getNodesByIds?.([id], { cache: true })",
      'store["getNodesByIds"]([id], { cache: false })',
      // (the logfile store: inspect().value, not getNodesByIds)
      "store.getNodesByIds([id], { cache: false })",
      "function read(id) { return store.getNodesByIds([id], { cache: false })[0] }",
      "function read(id) { store.inspect?.(); return store.getNodesByIds?.([id], { cache: false }) }",
      "(store as unknown as Internals).pendingNode(entry)",
      "store.flush?.()",
      "fs.readFileSync(file)",
      "fs.openSync(file, 'r')",
      "fs.promises.readFile(file)",
      'import { readFileSync } from "node:fs"',
      'import fsp from "node:fs/promises"',
      'import { defineRpcFunction } from "devframe"',
      'import { DevTools } from "@vitejs/devtools"',
      'import { getDataStore } from "little-gatsby/node"',
      'import { type A, b } from "devframe"',
      'import "@vitejs/devtools-kit"',
      'const m = await import("little-gatsby")',
      'export { x } from "devframe"',
    ]
    for (const line of bad) expect(violations(line), line).not.toEqual([])
    const good = [
      'import type { DataStore } from "little-gatsby/node"',
      'import { type DevframeDefinition, type DevframeNodeContext as C } from "devframe"',
      'import fs from "node:fs"',
      "fs.readdirSync(dir); fs.statSync(file)",
      "function read(id) { const i = store.inspect?.(); if (i) return i.value(id); return store.getNodesByIds([id], { cache: false })[0] }",
      "function read(id) { if (typeof store.inspect?.().value === 'function') return x; return store.getNodesByIds?.([id], { cache: false })[0] }",
      "store.inspect?.().value(id)",
      "// store.getNodes() in a comment",
      'const s = "https://example.com" // store.close()',
      "const ready = true",
    ]
    for (const line of good) expect(violations(line), line).toEqual([])
  })
})
