import fs from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { built, pkgDir } from "./offline-cli-helpers"
import { lineOf, stripComments } from "./guard-helpers"

// a static scan of the offline tools (src/offline): they open the store read-only and never write
// to it nor next to it (only to their own temp dirs), load devframe only for the commands that
// serve, and stay out of the Vite plugin's dist (the plugin path is guarded by guard.test.ts)

const offline = path.join(pkgDir, "src/offline")

/** the only modules that write files: the archive extractor and the temp dirs */
const WRITERS = new Set(["extract.ts", "temp.ts"])
/** fs members that read (any module) */
const READ_FS = new Set([
  "existsSync",
  "statSync",
  "lstatSync",
  "fstatSync",
  "readdirSync",
  "readFileSync",
  "readSync",
  "openSync",
  "closeSync",
  "realpathSync",
  "createReadStream",
  "Stats",
  "Dirent",
])
/** fs members that write (writers only) */
const WRITE_FS =
  /^(write|append|mkdir|mkdtemp|rm|rename|copyFile|cp|truncate|ftruncate|unlink|createWriteStream|symlink|link|chmod|chown|lchown|utimes|futimes|lutimes)/
/** store methods that write, flush or drop state */
const STORE_WRITES = [
  "setNode",
  "deleteNode",
  "persist",
  "compact",
  "clear",
  "flush",
  "trimCache",
  "getNodeForUpdate",
  "encodeWork",
  "pendingNode",
]
/** modules that may load devframe at runtime (reached from cli.ts by a dynamic import only) */
const DEVFRAME_USERS = new Set(["serve.ts", "mcp.ts"])

/** the text between the parenthesis at `open` and its match (strings skipped) */
function argsAt(code: string, open: number): string {
  let depth = 0
  for (let i = open; i < code.length; i++) {
    const c = code[i]!
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1
      while (j < code.length && code[j] !== c) j += code[j] === "\\" ? 2 : 1
      i = j
    } else if (c === "(") depth++
    else if (c === ")" && --depth === 0) return code.slice(open + 1, i)
  }
  return code.slice(open + 1)
}

function violations(name: string, source: string): string[] {
  const code = stripComments(source)
  const found: string[] = []
  const report = (index: number, what: string) => found.push(`${lineOf(code, index)}: ${what}`)
  const writer = WRITERS.has(name)

  // stores: one read-only logfile store, opened in open.ts
  for (const m of code.matchAll(/\bnew\s+(\w*DataStore)\b\s*(\()?/g)) {
    if (m[1] !== "LogFileDataStore") report(m.index, `new ${m[1]}`)
    else if (name !== "open.ts") report(m.index, "new LogFileDataStore outside open.ts")
    else if (!m[2] || !/\breadonly\s*:\s*true\b/.test(argsAt(code, m.index + m[0].length - 1)))
      report(m.index, "new LogFileDataStore without readonly: true")
  }
  for (const m of code.matchAll(/\.\s*(\w+)\s*(?:\?\.)?\s*(?:<[^>()]*>)?\s*\(/g))
    if (STORE_WRITES.includes(m[1]!)) report(m.index, `.${m[1]}()`)
  for (const m of code.matchAll(/\[\s*["'`](\w+)["'`]\s*\]/g))
    if (STORE_WRITES.includes(m[1]!)) report(m.index, `["${m[1]}"]`)
  for (const m of code.matchAll(/["'`]little-gatsby-datastore-sqlite["'`]/g))
    report(m.index, "the SQLite store (logfile only)")

  // files: fs as a default import, members read-only outside the writers
  for (const m of code.matchAll(
    /^\s*import\s+(type\s+)?([^"'`]*?)\s*from\s*["'`]([^"'`]+)["'`]/gm,
  )) {
    const [, typeOnly, names, specifier] = m
    if (specifier!.startsWith("node:fs") && (specifier !== "node:fs" || names !== "fs"))
      report(m.index, `import ${names} from "${specifier}"`)
    if (specifier === "node:child_process") report(m.index, "node:child_process")
    const allTypes = typeOnly || /^\{(\s*type\s+\w+(\s+as\s+\w+)?\s*,?)*\s*\}$/.test(names!)
    if (/^(devframe|@devframes\/)/.test(specifier!) && !allTypes && !DEVFRAME_USERS.has(name))
      report(m.index, `runtime import of "${specifier}"`)
    if (/^little-gatsby(\/|$)/.test(specifier!) && !allTypes)
      report(m.index, `static runtime import of "${specifier}" (core is loaded by open.ts)`)
    if (/^\.\/(serve|mcp)$/.test(specifier!) && !allTypes)
      report(m.index, `static import of "${specifier}" (devframe for every command)`)
  }
  for (const m of code.matchAll(/\brequire\s*\(/g)) report(m.index, "require()")
  for (const m of code.matchAll(/\bimport\s*\(/g)) {
    const arg = argsAt(code, m.index + m[0].length - 1).trim()
    const ok =
      (name === "cli.ts" && /^["']\.\/(serve|mcp)["']$/.test(arg)) ||
      (name === "open.ts" && /^(["']little-gatsby\/node["']|pathToFileURL\()/.test(arg))
    if (!ok) report(m.index, `import(${arg})`)
  }
  for (const m of code.matchAll(/\bfs\s*\.\s*(\w+)/g)) {
    const member = m[1]!
    if (READ_FS.has(member)) continue
    if (!WRITE_FS.test(member)) report(m.index, `fs.${member}`)
    else if (!writer) report(m.index, `fs.${member} outside the writers`)
  }
  return found
}

const files = fs
  .readdirSync(offline)
  .filter((f) => /\.tsx?$/.test(f))
  .sort()

describe("guard: the offline tools only read the store", () => {
  it.each(files)("%s has no writes, store constructors or imports it must not have", (name) => {
    expect(violations(name, fs.readFileSync(path.join(offline, name), "utf8"))).toEqual([])
  })
})

/** the chunks a dist module loads, following `from "./x"` (and `import("./x")` when dynamic) */
function graph(entry: string, dynamic: boolean): Map<string, string> {
  const dist = path.join(pkgDir, "dist")
  const seen = new Map<string, string>()
  const visit = (file: string) => {
    if (seen.has(file)) return
    const code = fs.readFileSync(path.join(dist, file), "utf8")
    seen.set(file, code)
    for (const m of code.matchAll(/\bfrom\s*"\.\/([^"]+)"|\bimport\(\s*"\.\/([^"]+)"\s*\)/g))
      if (m[1] || dynamic) visit((m[1] ?? m[2])!)
  }
  visit(entry)
  return seen
}

/** the source modules bundled into a chunk (rolldown's `// src/…` markers) */
const modulesOf = (code: string) => [...code.matchAll(/^\/\/ (src\/\S+)$/gm)].map((m) => m[1]!)

describe.runIf(built)("guard: the built package", () => {
  it("keeps the offline tools out of the Vite plugin (dist/index.js and all it loads)", () => {
    const chunks = graph("index.js", true)
    expect(chunks.size).toBeGreaterThan(1)
    const modules = [...chunks.values()].flatMap(modulesOf)
    expect(modules).toEqual(expect.arrayContaining(["src/index.ts", "src/handlers.ts"]))
    expect(modules.filter((m) => m.startsWith("src/offline/"))).toEqual([])
    for (const [file, code] of chunks)
      for (const banned of [
        "createDevServer",
        "createMcpServer",
        "new LogFileDataStore",
        "openOffline",
        "devframe/adapters",
        "little-gatsby/node",
        "parseArgs",
      ])
        expect(code, `${file}: ${banned}`).not.toContain(banned)
  })

  it("loads devframe in the CLI only for serve and mcp (dynamic imports)", () => {
    const eager = graph("cli.js", false)
    const modules = [...eager.values()].flatMap(modulesOf)
    expect(modules).toEqual(expect.arrayContaining(["src/offline/cli.ts", "src/offline/open.ts"]))
    expect(modules.filter((m) => /offline\/(serve|mcp)\.ts$/.test(m))).toEqual([])
    for (const [file, code] of eager) {
      expect(code, file).not.toMatch(/from\s*"(devframe|@devframes\/)/)
      expect(code, file).not.toMatch(/createDevServer|createMcpServer/)
    }
    const all = [...graph("cli.js", true).values()]
    expect(all.flatMap(modulesOf)).toEqual(
      expect.arrayContaining(["src/offline/serve.ts", "src/offline/mcp.ts", "src/devframe.ts"]),
    )
    expect(all.some((code) => code.includes('from "devframe/adapters/dev"'))).toBe(true)
    expect(all.some((code) => code.includes('from "devframe/adapters/mcp"'))).toBe(true)
  })
})
