import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import {
  isSourceFile,
  nodeModulesPluginDirs,
  nodeModulesPluginNames,
  nodeModulesPlugins,
  nonSourceNodeModulesRe,
} from "../src/node/vite/source-files"
import { slash } from "../src/node/utils/paths"
import { freshState } from "./helpers"

const pluginDirs = [
  "/site/node_modules/gatsby-plugin-ts",
  "/site/node_modules/@scope/gatsby-plugin-x",
]

const cases: [string, boolean][] = [
  ["/site/src/pages/index.tsx", true],
  ["/workspace/packages/ui/button.tsx", true], // linked workspace package
  ["/site/node_modules/gatsby-theme-blog/src/post.tsx", true],
  ["/site/node_modules/gatsby-plugin-ts/gatsby-browser.ts", true],
  ["/site/node_modules/gatsby-plugin-ts/templates/demo.tsx", true],
  ["/site/node_modules/dep/node_modules/gatsby-theme-blog/src/post.tsx", true], // nested theme
  ["/site/node_modules/@scope/gatsby-plugin-x/gatsby-ssr.tsx", true],
  // not compiled: other packages, a plugin's own dependencies, a dir that only starts like a plugin's
  ["/site/node_modules/some-lib/index.ts", false],
  ["/site/node_modules/gatsby-plugin-ts/node_modules/dep/index.ts", false],
  ["/site/node_modules/gatsby-plugin-ts-other/gatsby-browser.ts", false],
  ["/site/node_modules/gatsby-theme-blog/node_modules/dep/index.ts", false],
]

describe("files compiled like the site's sources", () => {
  it.each(cases)("%s: %s", (file, compiled) => {
    expect(isSourceFile(file, pluginDirs)).toBe(compiled)
    // Vite's oxc.exclude pattern agrees
    expect(nonSourceNodeModulesRe(pluginDirs).test(file)).toBe(!compiled)
  })

  it("compiles only themes in node_modules without npm plugins", () => {
    expect(isSourceFile("/site/node_modules/gatsby-plugin-ts/gatsby-browser.ts", [])).toBe(false)
    expect(nonSourceNodeModulesRe([]).test("/site/node_modules/gatsby-theme-a/x.ts")).toBe(false)
    expect(nonSourceNodeModulesRe([]).test("/site/node_modules/a/x.ts")).toBe(true)
  })
})

describe("nodeModulesPluginDirs", () => {
  it("uses the real directory of symlinked plugins (like the module ids Vite uses)", () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "goatly-plugin-dirs-")))
    try {
      // pnpm: node_modules/<name> links into node_modules/.pnpm; a local plugins/ dir can link too
      const store = path.join(
        tmp,
        "node_modules/.pnpm/gatsby-plugin-a@1.0.0/node_modules/gatsby-plugin-a",
      )
      fs.mkdirSync(store, { recursive: true })
      fs.mkdirSync(path.join(tmp, "plugins"))
      fs.symlinkSync(store, path.join(tmp, "node_modules/gatsby-plugin-a"), "dir")
      fs.symlinkSync(store, path.join(tmp, "plugins/local-link"), "dir")
      freshState([
        {
          name: "a",
          resolve: slash(path.join(tmp, "node_modules/gatsby-plugin-a")),
        },
        {
          name: "local-link",
          resolve: slash(path.join(tmp, "plugins/local-link")),
        },
        { name: "site", resolve: slash(tmp) },
        { name: "internal", resolve: "internal-data-bridge" },
      ])
      // (Windows: also the native real path, which expands 8.3 short names like RUNNER~1 in %TEMP%)
      const forms = [
        ...new Set([
          slash(store),
          ...(process.platform === "win32" ? [slash(fs.realpathSync.native(store))] : []),
        ]),
      ]
      expect(nodeModulesPluginDirs()).toEqual([...forms, ...forms])
      // develop renders them through Vite and doesn't pre-bundle them
      expect(nodeModulesPluginNames()).toEqual(["a", "local-link"])
    } finally {
      freshState()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("names a package that replaces a Gatsby plugin after itself, as the site imports it", () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "goatly-plugin-dirs-")))
    try {
      const dir = path.join(tmp, "node_modules/@goatly/source-x")
      fs.mkdirSync(dir, { recursive: true })
      // (the plugin runs as "gatsby-source-x", the name in goatly.replaces)
      freshState([
        { name: "gatsby-source-x", packageName: "@goatly/source-x", resolve: slash(dir) },
      ])
      expect(nodeModulesPluginNames()).toEqual(["@goatly/source-x"])
      expect(nodeModulesPlugins()).toEqual([{ name: "@goatly/source-x", dir: slash(dir) }])
    } finally {
      freshState()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
