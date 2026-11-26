import { execFileSync } from "node:child_process"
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
  return fs.mkdtempSync(path.join(os.tmpdir(), "lg-loader-"))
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
    expect(mod.url).toBe(`file://${path.join(dir, "gatsby-node.ts")}`)
    expect(fs.readdirSync(dir).some((f) => f.includes(".lg-"))).toBe(false)
  })

  // (in a Node process of its own, with dist, so after `pnpm build` like the e2e tests: under
  // vitest, its module runner imports the source files themselves, so the other tests here don't
  // run the bundle)
  it("imports bundles from memory, under a URL that stays the same while the code does", () => {
    const dir = tmp()
    const util = `export enum Kind { A = "a" }\nexport const kind = (): string => Kind.A`
    fs.writeFileSync(path.join(dir, "util.ts"), util)
    const file = path.join(dir, "gatsby-node.ts")
    fs.writeFileSync(
      file,
      `import fs from "node:fs"\nimport { kind } from "./util"\n` +
        `export const result = { kind: kind(), dir: __dirname, url: import.meta.url, files: fs.readdirSync(__dirname).sort() }`,
    )
    fs.writeFileSync(path.join(dir, "kind.js"), `module.exports = { kind: "cjs" }`)
    fs.writeFileSync(
      path.join(dir, "gatsby-node.js"),
      `const path = require("path")\nconst { kind } = require("./kind")\nexports.result = { kind, file: path.basename(__filename) }`,
    )
    fs.writeFileSync(
      path.join(dir, "gatsby-config.mjs"),
      `export default { siteMetadata: { title: "x" }, pathPrefix: "blog/" }`,
    )
    const write = (file: string, content: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, content)
    }
    // a workspace plugin reached through a symlink (monorepos, a symlinked tmpdir on macOS), with a
    // dependency hoisted above its real directory: Node's resolver gives the import the real path
    const repo = tmp()
    write(path.join(repo, "node_modules/hoisted/index.js"), `module.exports = "hoisted"`)
    const plugin = path.join(repo, "packages/plugin")
    write(path.join(plugin, "util.ts"), util)
    write(
      path.join(plugin, "gatsby-node.ts"),
      `import hoisted from "hoisted"\nimport { kind } from "./util"\n` +
        `export const result = { kind: kind(), hoisted, dir: __dirname }`,
    )
    const links = tmp()
    fs.symlinkSync(plugin, path.join(links, "plugin"), "dir")
    // and a symlinked file: it resolves from the link's directory, not from the target's
    write(path.join(links, "node_modules/local/index.js"), `module.exports = "local"`)
    write(
      path.join(repo, "shared/gatsby-node.ts"),
      `import local from "local"\nexport const result = { local }`,
    )
    fs.symlinkSync(
      path.join(repo, "shared/gatsby-node.ts"),
      path.join(links, "gatsby-node.ts"),
      "file",
    )
    const dist = (file: string) =>
      JSON.stringify(pathToFileURL(path.join(import.meta.dirname, "../dist/node", file)).href)
    const cache = tmp()
    const run = () =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `const { importModule, normalizeModuleExports } = await import(${dist("loader/import-module.js")})\n` +
              `const { loadConfigFile, normalizeConfig } = await import(${dist("config/index.js")})\n` +
              `const { siteMetadata, pathPrefix } = normalizeConfig((await loadConfigFile(${JSON.stringify(dir)})).config)\n` +
              `console.log(JSON.stringify({\n` +
              `  ts: (await importModule(${JSON.stringify(file)})).result,\n` +
              `  cjs: normalizeModuleExports(await importModule(${JSON.stringify(path.join(dir, "gatsby-node.js"))})).result,\n` +
              `  config: { siteMetadata, pathPrefix },\n` +
              `  linked: (await importModule(${JSON.stringify(path.join(links, "plugin/gatsby-node.ts"))})).result,\n` +
              `  linkedFile: (await importModule(${JSON.stringify(path.join(links, "gatsby-node.ts"))})).result,\n` +
              `}))`,
          ],
          { encoding: "utf8", env: { ...process.env, NODE_COMPILE_CACHE: cache } },
        ),
      )
    expect(run()).toEqual({
      ts: {
        kind: "a",
        dir,
        url: pathToFileURL(file).href,
        // nothing is written next to the file
        files: ["gatsby-config.mjs", "gatsby-node.js", "gatsby-node.ts", "kind.js", "util.ts"],
      },
      cjs: { kind: "cjs", file: "gatsby-node.js" },
      config: { siteMetadata: { title: "x" }, pathPrefix: "/blog" },
      linked: { kind: "a", hoisted: "hoisted", dir: fs.realpathSync(plugin) },
      linkedFile: { local: "local" },
    })
    const entries = fs.readdirSync(cache, { recursive: true }).length
    // (the compile cache keeps one entry for each, not one per process)
    run()
    expect(fs.readdirSync(cache, { recursive: true }).length).toBe(entries)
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
