import fs from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { built, pkgDir } from "./offline-cli-helpers"
import { lineOf, stripComments } from "./guard-helpers"

// a static scan of the offline tools (src/offline): they open the store read-only and never write
// to it nor next to it (only to their own temp dirs and to an export target), load devframe only for
// the commands that serve, and stay out of the Vite plugin's dist (the plugin path is guarded by
// guard.test.ts)

const offline = path.join(pkgDir, "src/offline")

/** the only modules that write files: the archive extractor, the temp dirs, the export target */
const WRITERS = new Set(["extract.ts", "temp.ts", "export.ts"])
/** the flags each writer opens files with (anything else: a violation) */
const OPEN_FLAGS: Record<string, string[]> = {
  "extract.ts": ['"r"', '"wx"'],
  "temp.ts": [],
  "export.ts": ['options.force ? "w" : "wx"'],
}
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

/** the arguments of a call, split at the top-level commas */
function splitArgs(args: string): string[] {
  const out: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < args.length; i++) {
    const c = args[i]!
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1
      while (j < args.length && args[j] !== c) j += args[j] === "\\" ? 2 : 1
      i = j
    } else if ("([{".includes(c)) depth++
    else if (")]}".includes(c)) depth--
    else if (c === "," && depth === 0) {
      out.push(args.slice(start, i).trim())
      start = i + 1
    }
  }
  out.push(args.slice(start).trim())
  return out.filter((a) => a !== "")
}

/** the code with the text of "…" and '…' strings blanked (templates kept: their `${}` is code) */
const blankStrings = (code: string) =>
  code.replace(
    /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g,
    (s) => s[0] + " ".repeat(s.length - 2) + s[0],
  )

function violations(name: string, source: string): string[] {
  const code = stripComments(source)
  const bare = blankStrings(code)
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
  for (const m of bare.matchAll(/\.\s*(\w+)\s*(?:\?\.)?\s*(?:<[^>()]*>)?\s*\(/g))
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
  for (const m of bare.matchAll(/\bfs\s*\.\s*(\w+)/g)) {
    const member = m[1]!
    if (READ_FS.has(member)) continue
    if (!WRITE_FS.test(member)) report(m.index, `fs.${member}`)
    else if (!writer) report(m.index, `fs.${member} outside the writers`)
    else if (member === "createWriteStream" && name !== "export.ts")
      report(m.index, "fs.createWriteStream outside export.ts")
  }
  // (openSync: "r" outside the writers, their own flags in them)
  for (const m of code.matchAll(/\bfs\s*\.\s*openSync\s*\(/g)) {
    const flags = splitArgs(argsAt(code, m.index + m[0].length - 1))[1] ?? "(none)"
    if (flags !== '"r"' && !(writer && OPEN_FLAGS[name]!.includes(flags)))
      report(m.index, `fs.openSync with ${flags}`)
  }
  for (const m of code.matchAll(/\bfs\s*\.\s*(createReadStream)\s*\(/g)) {
    const options = splitArgs(argsAt(code, m.index + m[0].length - 1))[1] ?? ""
    if (/\bflags?\s*:/.test(options)) report(m.index, `fs.${m[1]} with flags`)
  }
  return found
}

const files = fs
  .readdirSync(offline)
  .filter((f) => /\.tsx?$/.test(f))
  .sort()

describe("guard: the offline tools only read the store", () => {
  it("scans every offline module", () => {
    expect(files).toEqual(
      expect.arrayContaining([
        "check.ts",
        "cli.ts",
        "errors.ts",
        "export.ts",
        "extract.ts",
        "mcp.ts",
        "open.ts",
        "preflight.ts",
        "queries.ts",
        "resolve.ts",
        "serve.ts",
        "temp.ts",
      ]),
    )
    expect(fs.readdirSync(offline, { withFileTypes: true }).filter((e) => e.isDirectory())).toEqual(
      [],
    )
  })

  it.each(files)("%s has no writes, store constructors or imports it must not have", (name) => {
    expect(violations(name, fs.readFileSync(path.join(offline, name), "utf8"))).toEqual([])
  })

  it("opens the one store in open.ts, read-only", () => {
    const code = stripComments(fs.readFileSync(path.join(offline, "open.ts"), "utf8"))
    expect(code.match(/\bnew\s+LogFileDataStore\s*\(/g)).toHaveLength(1)
  })

  it("finds what it guards against", () => {
    const bad: [string, string][] = [
      ["open.ts", "const s = new LogFileDataStore({ dir })"],
      ["open.ts", "const s = new LogFileDataStore({ dir, readonly: false })"],
      ["open.ts", "const s = new LogFileDataStore(options)"],
      ["queries.ts", "const s = new LogFileDataStore({ dir, readonly: true })"],
      ["open.ts", "const s = new SqliteDataStore({ file, readonly: true })"],
      ["open.ts", 'import { SqliteDataStore } from "little-gatsby-datastore-sqlite"'],
      ["cli.ts", "store.setNode(node)"],
      ["cli.ts", "store.deleteNode?.(node)"],
      ["mcp.ts", "await opened.store.persist()"],
      ["check.ts", "store.compact()"],
      ["check.ts", "store.clear()"],
      ["queries.ts", "store.flush()"],
      ["queries.ts", 'store["persist"]()'],
      ["queries.ts", "store.getNodeForUpdate(id)"],
      ["open.ts", "fs.writeFileSync(file, x)"],
      ["open.ts", "fs.appendFileSync(file, x)"],
      ["resolve.ts", "fs.mkdirSync(dir)"],
      ["preflight.ts", "fs.rmSync(dir)"],
      ["preflight.ts", "fs.renameSync(a, b)"],
      ["preflight.ts", "fs.copyFileSync(a, b)"],
      ["preflight.ts", "fs.truncateSync(file)"],
      ["preflight.ts", "fs.ftruncateSync(fd)"],
      ["preflight.ts", "fs.unlinkSync(file)"],
      ["check.ts", "fs.createWriteStream(file)"],
      ["extract.ts", "fs.createWriteStream(file)"],
      ["check.ts", "fs.promises.readFile(file)"],
      ["resolve.ts", 'fs.openSync(file, "r+")'],
      ["resolve.ts", 'fs.openSync(file, "a")'],
      ["resolve.ts", "fs.openSync(file)"],
      ["resolve.ts", "fs.openSync(file, flags)"],
      ["extract.ts", 'fs.openSync(file, "w")'],
      ["export.ts", 'fs.openSync(file, "w")'],
      ["preflight.ts", 'fs.createReadStream(file, { flags: "r+" })'],
      ["open.ts", 'import { writeFileSync } from "node:fs"'],
      ["open.ts", 'import fsp from "node:fs/promises"'],
      ["cli.ts", 'import { spawn } from "node:child_process"'],
      ["cli.ts", 'import { createDevServer } from "devframe/adapters/dev"'],
      ["queries.ts", 'import { createMcpServer } from "devframe/adapters/mcp"'],
      ["queries.ts", 'import { LogFileDataStore } from "little-gatsby/node"'],
      ["cli.ts", 'import { servePanel } from "./serve"'],
      ["cli.ts", 'import { runMcp } from "./mcp"'],
      ["queries.ts", 'const m = await import("./serve")'],
      ["cli.ts", 'const m = await import("little-gatsby/node")'],
      ["open.ts", "const m = require('little-gatsby/node')"],
    ]
    for (const [name, line] of bad)
      expect(violations(name, line), `${name}: ${line}`).not.toEqual([])
    const good: [string, string][] = [
      ["open.ts", "const s = new LogFileDataStore({ dir: hit.dir, readonly: true, cacheSize })"],
      ["open.ts", 'import type { LogFileDataStore } from "little-gatsby/node"'],
      ["open.ts", 'const core = await import("little-gatsby/node")'],
      ["open.ts", "const core = await import(pathToFileURL(file).href)"],
      ["cli.ts", 'const { runMcp } = await import("./mcp")'],
      ["mcp.ts", 'import { createMcpServer } from "devframe/adapters/mcp"'],
      ["queries.ts", 'import type { DevframeDefinition } from "devframe"'],
      ["resolve.ts", 'const fd = fs.openSync(file, "r")'],
      ["resolve.ts", "fs.statSync(f); fs.lstatSync(f); fs.readdirSync(d); fs\n  .readFileSync(f)"],
      ["extract.ts", 'fs.openSync(target, "wx", 0o600); fs.mkdirSync(dir); fs.writeSync(fd, b)'],
      ["temp.ts", "fs.mkdtempSync(p); fs.writeFileSync(f, x, { flag: 'wx' }); fs.rmSync(d)"],
      ["export.ts", 'fs.openSync(file, options.force ? "w" : "wx", 0o644)'],
      ["export.ts", "fs.createWriteStream(file, { fd })"],
      ["check.ts", "// store.persist() in a comment"],
      ["check.ts", 'const s = "removed by the next persist (store.clear())"'],
    ]
    for (const [name, line] of good) expect(violations(name, line), `${name}: ${line}`).toEqual([])
  })
})

// ---- the built package --------------------------------------------------------------------------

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

  it("has one bin, little-gatsby-devtools, that runs dist/cli.js", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"))
    expect(pkg.bin).toEqual({ "little-gatsby-devtools": "./bin/little-gatsby-devtools.js" })
    expect(pkg.files).toEqual(expect.arrayContaining(["bin", "dist"]))
    const bin = fs.readFileSync(path.join(pkgDir, pkg.bin["little-gatsby-devtools"]), "utf8")
    expect(bin.startsWith("#!/usr/bin/env node\n")).toBe(true)
    expect(bin).toContain('from "../dist/cli.js"')
    expect(fs.statSync(path.join(pkgDir, "bin/little-gatsby-devtools.js")).mode & 0o111).not.toBe(0)
  })
})
