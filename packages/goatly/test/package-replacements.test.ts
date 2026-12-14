import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { createRequire } from "node:module"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  checkReplacedPackagesLoaded,
  mapReplacedSpecifier,
  noteReplacedPackageUse,
  registerGatsbyModuleHooks,
  setPackageReplacements,
} from "../src/node/compat/module-hooks"
import { loadPlugins, packageReplacements } from "../src/node/plugins/load-plugins"
import { reporter } from "../src/node/reporter"

/**
 * A plugin that replaces other packages (its package.json's `goatly.replaces`, as @goatly/image
 * replaces gatsby-plugin-sharp, gatsby-plugin-image and gatsby-transformer-sharp): what the
 * requires of other plugins load while it is in gatsby-config.
 */

function site() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "goatly-replaces-")))
  const write = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  write(
    "plugins/replacer/package.json",
    JSON.stringify({
      name: "replacer",
      version: "2.0.0",
      exports: { ".": "./index.js", "./sharp": "./sharp.js", "./package.json": "./package.json" },
      goatly: {
        replaces: {
          "gatsby-plugin-sharp": { ".": "./sharp" },
          "@scope/image": { ".": ".", "./utils": "./sharp" },
          "gatsby-transformer-sharp": {},
        },
      },
    }),
  )
  write("plugins/replacer/index.js", "module.exports = {}")
  write("plugins/replacer/sharp.js", "module.exports = {}")
  write("plugins/other/package.json", JSON.stringify({ name: "other", version: "1.0.0" }))
  write("plugins/other/index.js", "module.exports = {}")
  return { dir, replacer: path.join(dir, "plugins/replacer") }
}

afterEach(() => {
  setPackageReplacements(new Map())
  vi.restoreAllMocks()
})

describe("packageReplacements", () => {
  it("resolves the replacing modules of the plugins that declare them", () => {
    const { dir, replacer } = site()
    const replacements = packageReplacements([replacer, path.join(dir, "plugins/other")])
    expect([...replacements.keys()].sort()).toEqual([
      "@scope/image",
      "gatsby-plugin-sharp",
      "gatsby-transformer-sharp",
    ])
    expect(replacements.get("gatsby-plugin-sharp")).toEqual({
      by: "replacer",
      root: replacer,
      modules: { ".": path.join(replacer, "sharp.js") },
    })
    expect(replacements.get("@scope/image")!.modules).toEqual({
      ".": path.join(replacer, "index.js"),
      "./utils": path.join(replacer, "sharp.js"),
    })
  })
})

describe("mapReplacedSpecifier", () => {
  const setUp = () => {
    const s = site()
    setPackageReplacements(packageReplacements([s.replacer]))
    return { ...s, parent: path.join(s.dir, "node_modules/gatsby-remark-images/index.js") }
  }

  it("maps the replaced packages and their modules", () => {
    const { replacer, parent } = setUp()
    expect(mapReplacedSpecifier("gatsby-plugin-sharp", parent)).toBe(
      path.join(replacer, "sharp.js"),
    )
    expect(mapReplacedSpecifier("@scope/image", parent)).toBe(path.join(replacer, "index.js"))
    expect(mapReplacedSpecifier("@scope/image/utils", pathToFileURL(parent).href)).toBe(
      path.join(replacer, "sharp.js"),
    )
  })

  it("fails on a module of a replaced package that has no equivalent", () => {
    const { parent } = setUp()
    expect(() => mapReplacedSpecifier("gatsby-plugin-sharp/process-file", parent)).toThrow(
      `replacer replaces gatsby-plugin-sharp and has no equivalent of "gatsby-plugin-sharp/process-file" (required by ${parent})`,
    )
    expect(() => mapReplacedSpecifier("gatsby-transformer-sharp", parent)).toThrow(
      /no equivalent of "gatsby-transformer-sharp"/,
    )
  })

  it("leaves other packages, package.json and the requires of the packages themselves", () => {
    const { dir, replacer, parent } = setUp()
    expect(mapReplacedSpecifier("gatsby-plugin-sharpie", parent)).toBeUndefined()
    expect(mapReplacedSpecifier("./gatsby-plugin-sharp", parent)).toBeUndefined()
    expect(mapReplacedSpecifier("node:fs", parent)).toBeUndefined()
    expect(mapReplacedSpecifier("gatsby-plugin-sharp/package.json", parent)).toBeUndefined()
    // the replacing plugin's own requires
    expect(mapReplacedSpecifier("gatsby-plugin-sharp", path.join(replacer, "x.js"))).toBeUndefined()
    // the replaced package's, when it is installed (e.g. as a peer dependency)
    const own = path.join(dir, "node_modules/gatsby-plugin-image/dist/index.js")
    expect(mapReplacedSpecifier("gatsby-plugin-sharp", own)).toBeDefined()
    const sharpOwn = path.join(dir, "node_modules/gatsby-plugin-sharp/index.js")
    expect(mapReplacedSpecifier("gatsby-plugin-sharp/plugin-options", sharpOwn)).toBeUndefined()
    const scoped = path.join(dir, "node_modules/@scope/image/index.js")
    expect(mapReplacedSpecifier("@scope/image/other", scoped)).toBeUndefined()
  })

  it("maps nothing without a replacing plugin", () => {
    setUp()
    setPackageReplacements(new Map())
    expect(mapReplacedSpecifier("gatsby-plugin-sharp", "/x/index.js")).toBeUndefined()
  })
})

describe("require.resolve", () => {
  it("resolves the replaced packages as require does", () => {
    const { dir, replacer } = site()
    registerGatsbyModuleHooks()
    setPackageReplacements(packageReplacements([replacer]))
    const { resolve } = createRequire(path.join(dir, "node_modules/gatsby-remark-images/index.js"))
    // (names, not dependencies of the tests)
    const [sharp, transformer] = ["gatsby-plugin-sharp", "gatsby-transformer-sharp"]
    expect(resolve(sharp)).toBe(path.join(replacer, "sharp.js"))
    expect(() => resolve(transformer)).toThrow(/no equivalent/)
  })
})

describe("the replaced packages' own code", () => {
  /** a site with gatsby-plugin-sharp installed, and the warnings */
  const setUp = () => {
    const s = site()
    const sharp = path.join(s.dir, "node_modules/gatsby-plugin-sharp")
    fs.mkdirSync(sharp, { recursive: true })
    fs.writeFileSync(path.join(sharp, "package.json"), `{"name":"gatsby-plugin-sharp"}`)
    fs.writeFileSync(path.join(sharp, "index.js"), `exports.own = require("./other")`)
    fs.writeFileSync(path.join(sharp, "other.js"), `exports.other = true`)
    const warn = vi.spyOn(reporter, "warn").mockImplementation(() => {})
    return { ...s, sharp, warn, plugin: path.join(s.dir, "plugins/other/index.js") }
  }

  it("is reported once per installed copy, when a module outside it uses it", () => {
    const { dir, replacer, sharp, warn, plugin } = setUp()
    setPackageReplacements(packageReplacements([replacer]))
    // (not: its own modules, its package.json, the replacing plugin)
    noteReplacedPackageUse(path.join(sharp, "other.js"), path.join(sharp, "index.js"))
    noteReplacedPackageUse(path.join(sharp, "package.json"), plugin)
    noteReplacedPackageUse(path.join(replacer, "sharp.js"), plugin)
    expect(warn).not.toHaveBeenCalled()
    noteReplacedPackageUse(pathToFileURL(path.join(sharp, "index.js")).href, plugin)
    noteReplacedPackageUse(path.join(sharp, "other.js"), plugin)
    expect(warn.mock.calls).toEqual([
      [
        `replacer replaces gatsby-plugin-sharp, but ${plugin} loads gatsby-plugin-sharp's own code (${sharp}): both run in this build, and what they make can differ. Require or import "gatsby-plugin-sharp" by its name to get replacer.`,
      ],
    ])
    const nested = path.join(dir, "node_modules/x/node_modules/gatsby-plugin-sharp/index.js")
    noteReplacedPackageUse(nested, undefined)
    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn.mock.calls[1]![0]).toMatch(/^replacer replaces gatsby-plugin-sharp, but a module /)
  })

  it("is found among the loaded modules, also when loaded before the replacements were set", () => {
    const { replacer, sharp, warn, plugin } = setUp()
    expect(createRequire(plugin)(sharp).own.other).toBe(true)
    setPackageReplacements(packageReplacements([replacer]))
    checkReplacedPackagesLoaded()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]![0]).toContain(`loads gatsby-plugin-sharp's own code (${sharp})`)
  })

  it("is not reported for a replacement installed under the replaced package's name", () => {
    const { sharp, warn, plugin } = setUp()
    // (as with "gatsby-plugin-sharp": "npm:replacer@^2")
    setPackageReplacements(
      new Map([["gatsby-plugin-sharp", { by: "replacer", root: sharp, modules: {} }]]),
    )
    noteReplacedPackageUse(path.join(sharp, "index.js"), plugin)
    expect(warn).not.toHaveBeenCalled()
  })

  it("is not reported without a replacing plugin", () => {
    const { sharp, warn, plugin } = setUp()
    noteReplacedPackageUse(path.join(sharp, "index.js"), plugin)
    expect(warn).not.toHaveBeenCalled()
  })
})

describe("loadPlugins", () => {
  const load = (dir: string, plugins: any[]) =>
    loadPlugins({
      rootDir: dir,
      plugins,
      siteMetadata: {},
      internalPluginsBefore: [],
      createPageCreator: (options) => ({ name: "page-creator", resolve: dir, module: {}, options }),
    })

  it("lists the replaced packages as plugins without APIs after the replacing one", async () => {
    const { dir, replacer } = site()
    const plugins = await load(dir, ["replacer", "other"])
    const names = plugins.map((p) => p.name)
    expect(names.slice(names.indexOf("replacer"), names.indexOf("other") + 1)).toEqual([
      "replacer",
      "gatsby-plugin-sharp",
      "@scope/image",
      "gatsby-transformer-sharp",
      "other",
    ])
    const sharp = plugins.find((p) => p.name === "gatsby-plugin-sharp")!
    // (the replacing plugin's directory, with forward slashes like every plugin's `resolve`)
    expect(sharp).toMatchObject({
      version: "2.0.0",
      resolve: replacer.replaceAll("\\", "/"),
      nodeAPIs: [],
    })
    expect(sharp.browserAPIs).toEqual([])
    expect(sharp.ssrAPIs).toEqual([])
    expect(sharp.gatsbyNodePath).toBeUndefined()
    // and sets the replacements for the plugins' requires
    expect(mapReplacedSpecifier("gatsby-plugin-sharp", path.join(dir, "x.js"))).toBe(
      path.join(replacer, "sharp.js"),
    )
  })
})
