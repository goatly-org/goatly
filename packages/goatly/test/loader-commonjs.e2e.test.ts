import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import { afterAll, describe, expect, it } from "vitest"
import { removeSite } from "./e2e-helpers"

/**
 * A gatsby-node file is compiled to CommonJS when its nearest tsconfig.json says `module: commonjs`
 * (as ts-node did, and as Gatsby 5 compiles gatsby-node.ts): then a named import of a CommonJS
 * package that Node's ES module loader can't name works (`import { read } from "gray-matter"`).
 * Otherwise, for .mts files and in `"type": "module"` packages, it stays an ES module. (In a child
 * process: vitest's own module loader is more lenient than Node's.)
 */

const loader = pathToFileURL(
  path.resolve(import.meta.dirname, "../dist/node/loader/import-module.js"),
).href

/** a site whose gatsby-node imports a name that Node's ES module loader can't see */
function site(tsconfig: string | undefined, pkg: object = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "goatly-loader-cjs-")))
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "site", ...pkg }))
  if (tsconfig) fs.writeFileSync(path.join(dir, "tsconfig.json"), tsconfig)
  // (like gray-matter: `module.exports = matter; matter.read = …`)
  const lib = path.join(dir, "node_modules/cjs-lib")
  fs.mkdirSync(lib, { recursive: true })
  fs.writeFileSync(
    path.join(lib, "index.js"),
    `function matter() {}\nmatter.read = () => "read"\nmodule.exports = matter\n`,
  )
  for (const ext of ["ts", "mts"])
    fs.writeFileSync(
      path.join(dir, `gatsby-node.${ext}`),
      `import { read } from "cjs-lib"\nexport const onPreInit = (): string => read()\nexport const dir = __dirname\n`,
    )
  return dir
}

/** what loading the site's gatsby-node gives: its values, or the error */
function load(dir: string, ext = "ts") {
  const out = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const { importModule, normalizeModuleExports } = await import(${JSON.stringify(loader)})
try {
  const mod = normalizeModuleExports(await importModule(${JSON.stringify(path.join(dir, `gatsby-node.${ext}`))}))
  console.log(JSON.stringify({ read: mod.onPreInit(), dir: mod.dir }))
} catch (e) {
  console.log(JSON.stringify({ error: e.message }))
}`,
    ],
    { encoding: "utf8" },
  )
  return JSON.parse(out) as { read?: string; dir?: string; error?: string }
}

describe("e2e: gatsby-node compiled to CommonJS under module: commonjs", () => {
  const dirs: string[] = []
  const make = (...args: Parameters<typeof site>) => {
    const dir = site(...args)
    dirs.push(dir)
    return dir
  }
  afterAll(() => dirs.forEach(removeSite))

  it("compiles to CommonJS when the tsconfig says module: commonjs", () => {
    const dir = make(`{\n  // a comment\n  "compilerOptions": { "module": "CommonJS", },\n}\n`)
    expect(load(dir)).toEqual({ read: "read", dir })
    expect(fs.readdirSync(dir).some((f) => f.includes(".goatly-"))).toBe(false)
  })

  it("stays an ES module otherwise, for .mts files and in type: module packages", () => {
    const cjs = `{ "compilerOptions": { "module": "commonjs" } }`
    const notNamed = /Named export 'read' not found/
    expect(load(make(undefined)).error).toMatch(notNamed)
    expect(load(make(`{ "compilerOptions": { "module": "esnext" } }`)).error).toMatch(notNamed)
    expect(load(make(cjs), "mts").error).toMatch(notNamed)
    expect(load(make(cjs, { type: "module" })).error).toMatch(notNamed)
  })
})
