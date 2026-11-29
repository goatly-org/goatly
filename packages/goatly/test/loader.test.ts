import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { describe, expect, it } from "vitest"
import {
  importModule,
  loadViteRolldown,
  normalizeModuleExports,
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
