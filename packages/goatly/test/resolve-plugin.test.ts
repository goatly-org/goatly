import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { freshState } from "./helpers"
import { loadPlugins } from "../src/node/plugins/load-plugins"
import { createPluginId, resolvePlugin } from "../src/node/plugins/resolve-plugin"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-resolve-plugin-"))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

function writePackage(dir: string, manifest: object, site = root) {
  fs.mkdirSync(path.join(site, dir), { recursive: true })
  fs.writeFileSync(path.join(site, dir, "package.json"), JSON.stringify(manifest))
}

writePackage("node_modules/gatsby-plugin-a", { name: "gatsby-plugin-a", version: "1.2.3" })
// a stand-in for a Gatsby plugin, installed under its own name and under the Gatsby plugin's
const standIn = {
  name: "@goatly/source-x",
  version: "0.1.0",
  goatly: { runsAs: "gatsby-source-x" },
}
writePackage("node_modules/@goatly/source-x", standIn)
writePackage("node_modules/gatsby-source-x", standIn)
writePackage("plugins/local-plugin", {})

describe("resolvePlugin", () => {
  it("names a plugin after its package", () => {
    expect(resolvePlugin("gatsby-plugin-a", root)).toMatchObject({
      name: "gatsby-plugin-a",
      packageName: "gatsby-plugin-a",
      version: "1.2.3",
      id: createPluginId("gatsby-plugin-a"),
    })
    // (a local plugin without a name: its directory's)
    expect(resolvePlugin("local-plugin", root)).toMatchObject({
      name: "local-plugin",
      packageName: "local-plugin",
    })
  })

  it("names a package after the Gatsby plugin it runs as, and keeps its package name", () => {
    for (const request of ["@goatly/source-x", "gatsby-source-x"]) {
      expect(resolvePlugin(request, root)).toMatchObject({
        name: "gatsby-source-x",
        packageName: "@goatly/source-x",
        version: "0.1.0",
        id: createPluginId("gatsby-source-x"),
      })
    }
  })

  it("keeps the name of a package that only replaces modules of other packages", () => {
    // (goatly.replaces, as @goatly/image: requires of gatsby-plugin-x load its modules instead)
    writePackage("node_modules/@goatly/x", {
      name: "@goatly/x",
      goatly: { replaces: { "gatsby-plugin-x": {} } },
    })
    expect(resolvePlugin("@goatly/x", root)).toMatchObject({
      name: "@goatly/x",
      packageName: "@goatly/x",
    })
  })
})

describe("loadPlugins", () => {
  const load = (site: string, plugins: any[]) => {
    freshState()
    return loadPlugins({
      rootDir: site,
      plugins,
      siteMetadata: {},
      internalPluginsBefore: [],
      createPageCreator: (options) => ({
        name: "page-creator",
        resolve: site,
        module: {},
        options,
      }),
    })
  }
  /** the names of the listed plugins (not the page creator and the site that goatly adds) */
  const names = async (site: string, plugins: any[]) =>
    (await load(site, plugins))
      .map((p) => p.name)
      .filter((n) => n !== "page-creator" && n !== "default-site-plugin")

  it("runs a stand-in as often as it is listed, under either of its names", async () => {
    expect(
      await names(root, [
        "@goatly/source-x",
        { resolve: "@goatly/source-x", options: { path: "b" } },
        // (the same package, installed under the Gatsby plugin's name)
        { resolve: "gatsby-source-x", options: { path: "c" } },
      ]),
    ).toEqual(["gatsby-source-x", "gatsby-source-x", "gatsby-source-x"])
    // (the Vite config uses its package's name)
    const plugins = await load(root, ["@goatly/source-x", "gatsby-plugin-a"])
    expect(plugins.filter((p) => p.packageName).map((p) => [p.name, p.packageName])).toEqual([
      ["gatsby-source-x", "@goatly/source-x"],
      ["gatsby-plugin-a", "gatsby-plugin-a"],
    ])
  })

  it("stops a site that lists a Gatsby plugin and a stand-in for it", async () => {
    const site = fs.mkdtempSync(path.join(root, "site-"))
    writePackage("node_modules/gatsby-source-x", { name: "gatsby-source-x" }, site)
    writePackage("node_modules/@goatly/source-x", standIn, site)
    writePackage("node_modules/@other/source-x", { ...standIn, name: "@other/source-x" }, site)
    await expect(load(site, ["gatsby-source-x", "@goatly/source-x"])).rejects.toThrow(
      `"@goatly/source-x" runs as "gatsby-source-x", which is in your plugins too: they would have the same node ids, node types and cache, and overwrite each other's nodes. Remove "gatsby-source-x" from your plugins (in gatsby-config, or in the theme that adds it).`,
    )
    await expect(load(site, ["@goatly/source-x", "@other/source-x"])).rejects.toThrow(
      `"@goatly/source-x" and "@other/source-x" each run as "gatsby-source-x": in your plugins together, they would have the same node ids, node types and cache, and overwrite each other's nodes. Keep one of them.`,
    )
    // (each of them alone)
    for (const plugin of ["gatsby-source-x", "@goatly/source-x", "@other/source-x"])
      expect(await names(site, [plugin, plugin])).toEqual(["gatsby-source-x"])
  })
})
