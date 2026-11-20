import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

/**
 * The plugin cache (`cache`) over several builds of a small site whose local plugin records what it
 * reads from the cache in each API (in trace.jsonl).
 */

const pkgDir = path.resolve(import.meta.dirname, "..")
const bin = path.join(pkgDir, "bin/little-gatsby.js")

const PLUGIN = `
const fs = require("fs")
const path = require("path")
const run = process.env.CACHE_PROBE_RUN
const log = (entry) =>
  fs.appendFileSync(path.join(process.cwd(), "trace.jsonl"), JSON.stringify({ run, ...entry }) + "\\n")

exports.onPreInit = () => log({ api: "onPreInit" })
exports.onPluginInit = async ({ cache }) => {
  log({ api: "onPluginInit", token: await cache.get("token") })
  await cache.set("init", run)
}
exports.sourceNodes = async ({ cache }) => {
  log({ api: "sourceNodes", init: await cache.get("init") })
  await cache.set("token", run)
}
`

function createSite(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-plugin-cache-"))
  const write = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  write("package.json", JSON.stringify({ name: "plugin-cache-site", private: true }))
  write("gatsby-config.js", `module.exports = { plugins: ["cache-probe"] }\n`)
  write(
    "plugins/cache-probe/package.json",
    JSON.stringify({ name: "cache-probe", version: "1.0.0" }),
  )
  write("plugins/cache-probe/gatsby-node.js", PLUGIN)
  write("src/pages/index.js", `export default function Index() {\n  return <h1>Home</h1>\n}\n`)
  const modules = path.join(dir, "node_modules")
  fs.mkdirSync(modules)
  fs.symlinkSync(pkgDir, path.join(modules, "gatsby"), "dir")
  for (const name of ["react", "react-dom"])
    fs.symlinkSync(
      fs.realpathSync(path.join(pkgDir, "node_modules", name)),
      path.join(modules, name),
      "dir",
    )
  return dir
}

describe("e2e: plugin cache lifecycle", () => {
  let site: string
  beforeAll(() => {
    site = createSite()
  })
  afterAll(() => {
    if (site) fs.rmSync(site, { recursive: true, force: true })
  })

  const build = (run: string) =>
    execFileSync(process.execPath, [bin, "build"], {
      cwd: site,
      stdio: "pipe",
      env: { ...process.env, LITTLE_GATSBY_SILENT: "1", CACHE_PROBE_RUN: run },
    })
  const trace = (run: string) =>
    fs
      .readFileSync(path.join(site, "trace.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.run === run)

  it("runs onPluginInit after the cache was invalidated (like Gatsby)", () => {
    build("1")
    expect(trace("1").find((e) => e.api === "sourceNodes").init).toBe("1")
    // a changed gatsby-config deletes the cache
    fs.appendFileSync(path.join(site, "gatsby-config.js"), "// changed\n")
    build("2")
    const entry = (api: string) => trace("2").find((e) => e.api === api)
    // onPluginInit no longer reads the deleted cache of the previous config …
    expect(entry("onPluginInit")).toEqual({ run: "2", api: "onPluginInit" })
    // … and what it writes is kept
    expect(entry("sourceNodes").init).toBe("2")
    expect(trace("2").map((e) => e.api)).toEqual(["onPreInit", "onPluginInit", "sourceNodes"])
  })
})
