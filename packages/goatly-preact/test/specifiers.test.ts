import fs from "node:fs"
import { spawnSync } from "node:child_process"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { preactFiles, PREACT_SPECIFIERS, resolveImport } from "../src/specifiers"
import { execFile, fixture, usePreactScript } from "./e2e-helpers"

const slash = (p: string) => p.replace(/\\/g, "/")
const hasBun = spawnSync("bun", ["--version"]).status === 0

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
})

describe("Preact's files", () => {
  it("resolves the ES modules an import loads, from the site", () => {
    const files = preactFiles(fixture)
    expect(slash(files.get("react")!)).toMatch(/\/preact\/compat\/dist\/compat\.mjs$/)
    expect(files.get("react-dom")).toBe(files.get("react"))
    expect(files.get("preact/compat")).toBe(files.get("react"))
    // the "import" condition, not "require" (compat/client.js) or "browser"
    expect(slash(files.get("react-dom/client")!)).toMatch(/\/preact\/compat\/client\.mjs$/)
    expect(slash(files.get("react-dom/server")!)).toMatch(/\/preact\/compat\/server\.mjs$/)
    expect(slash(files.get("react/jsx-runtime")!)).toMatch(/\/preact\/compat\/jsx-runtime\.mjs$/)
    expect(slash(files.get("preact")!)).toMatch(/\/preact\/dist\/preact\.mjs$/)
    expect(slash(files.get("preact-render-to-string")!)).toMatch(
      /\/preact-render-to-string\/dist\/index\.mjs$/,
    )
    for (const specifier of Object.keys(PREACT_SPECIFIERS))
      expect(fs.existsSync(files.get(specifier)!), specifier).toBe(true)
    // real paths: the same file whichever symlink it is reached through
    for (const file of files.values()) expect(fs.realpathSync(file)).toBe(file)
  })

  it("leaves use-sync-external-store to its own package", () => {
    expect(Object.keys(PREACT_SPECIFIERS).filter((s) => s.startsWith("use-sync"))).toEqual([])
  })

  it("resolves exports maps by Node's rules", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-preact-resolve-"))
    dirs.push(root)
    const pkg = (name: string, manifest: object, files: string[]) => {
      const dir = path.join(root, "node_modules", name)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, ...manifest }))
      for (const file of files) {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
        fs.writeFileSync(path.join(dir, file), "")
      }
    }
    fs.writeFileSync(path.join(root, "package.json"), "{}")
    pkg("conditions-only", { exports: { require: "./a.cjs", import: "./a.mjs" } }, [
      "a.cjs",
      "a.mjs",
    ])
    pkg(
      "nested",
      {
        exports: { "./sub": { browser: "./b.js", node: { import: "./n.mjs" }, default: "./d.js" } },
      },
      ["b.js", "n.mjs", "d.js"],
    )
    pkg("no-exports", { module: "./m.js", main: "./c.js" }, ["m.js", "c.js"])
    pkg("@scope/pkg", { exports: { ".": "./s.js" } }, ["s.js"])
    expect(slash(resolveImport("conditions-only", root))).toMatch(/\/a\.mjs$/)
    expect(slash(resolveImport("nested/sub", root))).toMatch(/\/n\.mjs$/)
    expect(slash(resolveImport("no-exports", root))).toMatch(/\/m\.js$/)
    expect(slash(resolveImport("@scope/pkg", root))).toMatch(/\/s\.js$/)
    expect(() => resolveImport("nested/missing", root)).toThrow(/not exported/)
    expect(() => resolveImport("not-installed", root)).toThrow()
  })

  it("explains what to install when Preact is missing", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-preact-missing-"))
    dirs.push(root)
    fs.writeFileSync(path.join(root, "package.json"), "{}")
    expect(() => preactFiles(root)).toThrow(/npm install preact preact-render-to-string/)
  })
})

describe("module hooks", () => {
  // the renderer's hooks, registered like goatly does at bootstrap
  const script = `${usePreactScript(fixture)}
const { createRequire } = await import("node:module")
const req = createRequire(${JSON.stringify(path.join(fixture, "package.json"))})
const imported = await import("react")
const compat = await import("preact/compat")
const { renderToString } = await import("react-dom/server")
console.log(JSON.stringify({
  same: req("react").useState === imported.useState && imported.useState === compat.useState,
  client: typeof req("react-dom/client").hydrateRoot,
  html: renderToString(imported.createElement("p", { className: "x" }, "Hi")),
}))
`
  const expected = { same: true, client: "function", html: '<p class="x">Hi</p>' }
  const last = (stdout: string) => JSON.parse(stdout.trim().split("\n").at(-1)!)

  it("map import and require() of React specifiers to one instance of Preact", () => {
    const out = execFile(process.execPath, ["--input-type=module", "-e", script], {
      cwd: fixture,
    })
    expect(last(out)).toEqual(expected)
    const resolved = execFile(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `${usePreactScript(fixture)}
const { createRequire } = await import("node:module")
const req = createRequire(${JSON.stringify(path.join(fixture, "package.json"))})
console.log(JSON.stringify([req.resolve("react"), req.resolve("react-dom/server")]))
`,
      ],
      { cwd: fixture },
    )
    const files = preactFiles(fixture)
    expect(last(resolved)).toEqual([files.get("react"), files.get("react-dom/server")])
  })

  it.runIf(hasBun)("map them with Bun's loader too", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-preact-bun-"))
    dirs.push(dir)
    const file = path.join(dir, "hooks.mjs")
    fs.writeFileSync(file, script)
    const run = spawnSync("bun", ["--bun", file], { cwd: fixture, encoding: "utf8" })
    expect(run.stderr).toBe("")
    expect(last(run.stdout)).toEqual(expected)
  })
})
