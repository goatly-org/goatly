import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { removeSite } from "./e2e-helpers"

const fixture = path.resolve(import.meta.dirname, "fixtures/kitchen-sink")
const bin = path.resolve(import.meta.dirname, "../bin/little-gatsby.js")
// (next to the fixture: its node_modules links are relative)
const site = path.resolve(import.meta.dirname, `fixtures/.docker-kitchen-sink-${process.pid}`)
const cacheDir = path.join(site, ".cache")

/** `gatsby build` with `args`, without a cache layout from the environment */
function build(...args: string[]): string {
  const env: NodeJS.ProcessEnv = { ...process.env, LITTLE_GATSBY_SILENT: "", CI: "1" }
  delete env.LITTLE_GATSBY_CACHE_LAYOUT
  return execFileSync(process.execPath, [bin, "build", "--prefix-paths", ...args], {
    cwd: site,
    encoding: "utf8",
    stdio: "pipe",
    env,
  })
}
const htmlUnchanged = (out: string) => Number(/static HTML.*?(\d+) unchanged/.exec(out)?.[1] ?? 0)
const partitioned = () => fs.existsSync(path.join(cacheDir, "data", "query-state", "head.json"))
const single = () => fs.existsSync(path.join(cacheDir, "data", "query-state.json"))

describe("e2e: gatsby build --docker", () => {
  beforeAll(() => {
    fs.cpSync(fixture, site, {
      recursive: true,
      verbatimSymlinks: true,
      filter: (src) => ![".cache", "public"].includes(path.relative(fixture, src)),
    })
  })
  afterAll(() => removeSite(site))

  it("builds with the partitioned cache layout, and keeps the cache on the next --docker build", () => {
    build("--docker")
    expect(partitioned()).toBe(true)
    expect(single()).toBe(false)
    expect(fs.existsSync(path.join(site, "public", "index.html"))).toBe(true)
    const again = build("--docker")
    expect(again).not.toMatch(/deleting the cache/)
    expect(htmlUnchanged(again)).toBeGreaterThan(0)
  })

  it("a build without it uses the configured layout (here: the default)", () => {
    const out = build()
    expect(out).toMatch(/"single" cache layout/)
    expect(single()).toBe(true)
    expect(partitioned()).toBe(false)
  })
})
