import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { afterEach, describe, expect, it, vi } from "vitest"
import { freshState } from "./helpers"
import { loadPlugins } from "../src/node/plugins/load-plugins"
import { reporter } from "../src/node/reporter"

// the real gatsby-transformer-remark (a dependency of the example blog): `plugins: Joi.subPlugins()`
const transformerRemark = path.dirname(
  createRequire(path.resolve(import.meta.dirname, "../../../examples/blog/package.json")).resolve(
    "gatsby-transformer-remark/package.json",
  ),
)

function site() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-plugin-options-"))
  const write = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  const plugin = (name: string, gatsbyNode?: string) => {
    write(`plugins/${name}/package.json`, JSON.stringify({ name, version: "1.0.0" }))
    write(`plugins/${name}/index.js`, `module.exports = () => ${JSON.stringify(name)}`)
    if (gatsbyNode) write(`plugins/${name}/gatsby-node.js`, gatsbyNode)
  }
  const load = (plugins: any[]) =>
    loadPlugins({
      rootDir: dir,
      plugins,
      siteMetadata: {},
      internalPluginsBefore: [],
      createPageCreator: (options) => ({ name: "page-creator", resolve: dir, module: {}, options }),
    })
  return { dir, write, plugin, load }
}

afterEach(() => vi.restoreAllMocks())

describe("pluginOptionsSchema", () => {
  it("passes plugins a Joi with subPlugins(), as Gatsby does", async () => {
    freshState()
    vi.spyOn(reporter, "warn").mockImplementation(() => {})
    const { dir, write, plugin, load } = site()
    plugin(
      "gatsby-remark-a",
      `exports.pluginOptionsSchema = ({ Joi }) => Joi.object({ x: Joi.number().default(1), tag: Joi.string() })`,
    )
    plugin("gatsby-remark-b")
    plugin("gatsby-remark-c")
    write("plugins/gatsby-remark-c/custom.js", `module.exports = () => "custom entry"`)
    // gatsby-plugin-mdx's schema (`gatsbyRemarkPlugins: Joi.subPlugins()`) and `subPlugins({ entry })`
    plugin(
      "plugin-mdx-like",
      `exports.pluginOptionsSchema = ({ Joi }) => { const schema = Joi.object({
        extensions: Joi.array().items(Joi.string()).default([".mdx"]),
        gatsbyRemarkPlugins: Joi.subPlugins().description("Use Gatsby-specific remark plugins"),
        modules: Joi.subPlugins({ entry: "custom" }),
      }); globalThis.__lgSubPluginsSchema = schema.describe(); return schema }`,
    )

    const plugins = await load([
      {
        resolve: transformerRemark,
        options: {
          plugins: ["gatsby-remark-b", { resolve: "gatsby-remark-a", options: { tag: "t" } }],
        },
      },
      {
        resolve: "plugin-mdx-like",
        options: {
          gatsbyRemarkPlugins: [{ resolve: "gatsby-remark-a" }],
          modules: ["gatsby-remark-c"],
        },
      },
    ])
    const remark = plugins.find((p) => p.name === "gatsby-transformer-remark")!
    expect(remark.subPluginPaths).toEqual(["plugins"])
    // validated with the transformer's schema (defaults included) and the sub-plugins' own
    expect(remark.pluginOptions.jsFrontmatterEngine).toBe(false)
    expect(remark.pluginOptions.plugins).toMatchObject([
      {
        name: "gatsby-remark-b",
        isSubPlugin: true,
        modulePath: path.join(dir, "plugins/gatsby-remark-b/index.js"),
      },
      { name: "gatsby-remark-a", pluginOptions: { tag: "t", x: 1, plugins: [] } },
    ])

    const mdx = plugins.find((p) => p.name === "plugin-mdx-like")!
    expect(mdx.subPluginPaths).toEqual(["gatsbyRemarkPlugins", "modules"])
    expect(mdx.pluginOptions).toMatchObject({
      extensions: [".mdx"],
      gatsbyRemarkPlugins: [{ name: "gatsby-remark-a", pluginOptions: { x: 1 } }],
      // `entry`: the sub-plugin's module is custom.js instead of its main file
      modules: [
        {
          name: "gatsby-remark-c",
          modulePath: path.join(dir, "plugins/gatsby-remark-c/custom.js"),
        },
      ],
    })
    expect((globalThis as any).__lgSubPluginsSchema.keys).toMatchObject({
      gatsbyRemarkPlugins: {
        type: "subPlugins",
        flags: { default: [], description: "Use Gatsby-specific remark plugins" },
      },
      modules: { type: "subPlugins", flags: { default: [], entry: "custom" } },
    })
    // sub-plugins load before their parents
    const names = plugins.map((p) => p.name)
    expect(names.indexOf("gatsby-remark-b")).toBeLessThan(
      names.indexOf("gatsby-transformer-remark"),
    )

    // the default is [] and the values are validated
    const defaults = await load(["plugin-mdx-like"])
    expect(defaults.find((p) => p.name === "plugin-mdx-like")!.pluginOptions).toMatchObject({
      gatsbyRemarkPlugins: [],
      modules: [],
    })
    await expect(
      load([{ resolve: "plugin-mdx-like", options: { gatsbyRemarkPlugins: [42] } }]),
    ).rejects.toThrow(/Invalid plugin options for "plugin-mdx-like"[\s\S]*gatsbyRemarkPlugins\[0\]/)
  })
})
