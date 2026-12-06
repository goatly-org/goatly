import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import { describe, expect, it, vi } from "vitest"
import {
  importModule,
  loadViteRolldown,
  normalizeModuleExports,
  removeStaleTempModules,
} from "../src/node/loader/import-module"
import { loadConfigFile, normalizeConfig } from "../src/node/config"

function tmp() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "goatly-loader-")))
}

describe("module loader (TypeScript / ESM / CommonJS)", () => {
  // a rolldown dependency of our own would install a second rolldown next to Vite's
  it("bundles with the rolldown that Vite runs", async () => {
    const { rolldownVersion } = await import("vite")
    expect((await loadViteRolldown()).VERSION).toBe(rolldownVersion)
    const pkg = JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, "../package.json"), "utf8"),
    )
    expect(pkg.dependencies.rolldown).toBeUndefined()
  })

  it("loads TypeScript with enums, extensionless imports and __dirname", async () => {
    const dir = tmp()
    fs.writeFileSync(
      path.join(dir, "util.ts"),
      `export enum Kind { A = "a" }\nexport const kind = (): string => Kind.A`,
    )
    fs.writeFileSync(
      path.join(dir, "gatsby-node.ts"),
      `import { kind } from "./util"\nexport const onPreInit = () => kind()\nexport const dir = __dirname\nexport const url = import.meta.url`,
    )
    const mod = normalizeModuleExports(await importModule(path.join(dir, "gatsby-node.ts")))
    expect(mod.onPreInit()).toBe("a")
    expect(mod.dir).toBe(dir)
    expect(mod.url).toBe(pathToFileURL(path.join(dir, "gatsby-node.ts")).href)
    expect(fs.readdirSync(dir).some((f) => f.includes(".goatly-"))).toBe(false)
  })

  describe("temp modules left behind (a process killed while it imported one)", () => {
    const temp = (pid: number, thread = 0) => `gatsby-node.ts.goatly-0123abcd-${pid}-${thread}.mjs`
    /** the id of a process that has ended */
    const endedPid = () => spawnSync(process.execPath, ["-e", ""]).pid
    const write = (dir: string, name: string, age = 0) => {
      const file = path.join(dir, name)
      fs.writeFileSync(file, "export {}\n")
      const time = new Date(Date.now() - age)
      fs.utimesSync(file, time, time)
    }

    it("removes the ones of processes that no longer run, and older ones under its own id", () => {
      const dir = tmp()
      const stale = temp(endedPid())
      // (the test's parent process, vitest, runs)
      const running = temp(process.ppid)
      // this process's: one it is importing, and one a process with the same id left 10 minutes ago
      const own = temp(process.pid, 1)
      const reused = temp(process.pid, 2)
      // one that is hours old, under an id that something else has by now (in a container: the
      // launcher of every run)
      const old = temp(process.ppid, 3)
      const notOne = "gatsby-node.ts.goatly-notes.mjs"
      for (const name of [stale, running, own, notOne]) write(dir, name)
      write(dir, reused, 600_000)
      write(dir, old, 2 * 3600_000)
      removeStaleTempModules(dir)
      expect(fs.readdirSync(dir).sort()).toEqual([running, own, notOne].sort())
      // once per directory: what appears later is another import's
      write(dir, stale)
      removeStaleTempModules(dir)
      expect(fs.existsSync(path.join(dir, stale))).toBe(true)
    })

    it("are removed from the directory of a file when it is loaded", async () => {
      const dir = tmp()
      const stale = temp(endedPid())
      write(dir, stale)
      fs.writeFileSync(path.join(dir, "gatsby-node.ts"), `export const a: number = 1`)
      expect((await importModule(path.join(dir, "gatsby-node.ts"))).a).toBe(1)
      expect(fs.readdirSync(dir)).toEqual(["gatsby-node.ts"])
    })

    it("measures their age with the file system's clock, not this machine's", async () => {
      const dir = tmp()
      // one that another running process wrote a moment ago, and one that is hours old – while this
      // machine's clock is two hours ahead of the file system's (a share whose server's clock is
      // behind, a faked clock)
      const running = temp(process.ppid)
      const old = temp(process.ppid, 3)
      write(dir, running)
      write(dir, old, 2 * 3600_000)
      fs.writeFileSync(path.join(dir, "gatsby-node.ts"), `export const a: number = 1`)
      const now = Date.now()
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now + 2 * 3600_000)
      try {
        expect((await importModule(path.join(dir, "gatsby-node.ts"))).a).toBe(1)
      } finally {
        clock.mockRestore()
      }
      expect(fs.readdirSync(dir).sort()).toEqual([running, "gatsby-node.ts"].sort())
    })
  })

  it("loads CommonJS gatsby-node files", async () => {
    const dir = tmp()
    fs.writeFileSync(
      path.join(dir, "gatsby-node.js"),
      `const path = require("path")\nexports.createPages = () => path.basename(__filename)`,
    )
    const mod = normalizeModuleExports(await importModule(path.join(dir, "gatsby-node.js")))
    expect(mod.createPages()).toBe("gatsby-node.js")
  })

  it("loads and normalizes ESM gatsby-config files", async () => {
    const dir = tmp()
    fs.writeFileSync(
      path.join(dir, "gatsby-config.mjs"),
      `export default { siteMetadata: { title: "x" }, pathPrefix: "blog/", plugins: ["a"] }`,
    )
    const { config } = await loadConfigFile(dir)
    const normalized = normalizeConfig(config)
    expect(normalized.siteMetadata.title).toBe("x")
    expect(normalized.pathPrefix).toBe("/blog")
    expect(normalized.trailingSlash).toBe("always")
    expect(normalized.plugins).toEqual(["a"])
  })
})
