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
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "goatly-plugin-options-")))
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
      }); globalThis.__goatlySubPluginsSchema = schema.describe(); return schema }`,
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
    expect((globalThis as any).__goatlySubPluginsSchema.keys).toMatchObject({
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

  it("validates schemas built with the plugin's own copy of Joi (another version)", async () => {
    freshState()
    const warn = vi.spyOn(reporter, "warn").mockImplementation(() => {})
    const { plugin, load } = site()
    // e.g. a plugin that depends on Joi 18 itself instead of using the `Joi` argument (Joi 17)
    const joi18 = createRequire(import.meta.url).resolve("joi-18")
    plugin(
      "own-joi",
      `const Joi = require(${JSON.stringify(joi18)})
      exports.pluginOptionsSchema = () => Joi.object({ count: Joi.number().default(1), label: Joi.string() })`,
    )

    const plugins = await load([{ resolve: "own-joi", options: { label: "x", extra: true } }])
    expect(plugins.find((p) => p.name === "own-joi")!.pluginOptions).toMatchObject({
      count: 1,
      label: "x",
      extra: true,
    })
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/unknown plugin options for "own-joi": extra/),
    )
    expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/invalid options schema/))

    await expect(load([{ resolve: "own-joi", options: { count: "many" } }])).rejects.toThrow(
      /Invalid plugin options for "own-joi"[\s\S]*"count" must be a number/,
    )
    // sub-plugins are rejected as for any schema without `plugins`
    await expect(load([{ resolve: "own-joi", options: { plugins: ["own-joi"] } }])).rejects.toThrow(
      /"plugins" must contain 0 items/,
    )
  })

  it("warns and skips validation for a schema that isn't a Joi object schema", async () => {
    const joi18 = createRequire(import.meta.url).resolve("joi-18")
    const cases = {
      "returns-nothing": "() => undefined",
      "returns-plain-object": "() => ({ type: 'object', $_root: {} })",
      "returns-string-schema": "({ Joi }) => Joi.string()",
      "returns-own-joi-string": `() => require(${JSON.stringify(joi18)}).string()`,
    }
    for (const [name, schema] of Object.entries(cases)) {
      freshState()
      const warn = vi.spyOn(reporter, "warn").mockImplementation(() => {})
      const { plugin, load } = site()
      plugin(name, `exports.pluginOptionsSchema = ${schema}`)
      const plugins = await load([{ resolve: name, options: { anything: 1 } }])
      expect(plugins.find((p) => p.name === name)!.pluginOptions, name).toMatchObject({
        anything: 1,
      })
      expect(warn, name).toHaveBeenCalledWith(
        `Plugin "${name}" has an invalid options schema so we cannot verify your configuration for it.`,
      )
      vi.restoreAllMocks()
    }
  })

  it("rejects sub-plugins for a plugin whose schema doesn't declare `plugins`, as Gatsby does", async () => {
    freshState()
    vi.spyOn(reporter, "warn").mockImplementation(() => {})
    const { plugin, load } = site()
    plugin("no-sub", `exports.pluginOptionsSchema = ({ Joi }) => Joi.object({ a: Joi.number() })`)
    plugin(
      "with-sub",
      `exports.pluginOptionsSchema = ({ Joi }) => Joi.object({ plugins: Joi.array() })`,
    )
    plugin("child")

    await expect(load([{ resolve: "no-sub", options: { plugins: ["child"] } }])).rejects.toThrow(
      /Invalid plugin options for "no-sub"[\s\S]*"plugins" must contain 0 items/,
    )
    // an empty list (what every plugin gets by default) still passes
    const empty = await load([{ resolve: "no-sub", options: { a: 1 } }])
    expect(empty.find((p) => p.name === "no-sub")!.pluginOptions).toMatchObject({
      a: 1,
      plugins: [],
    })
    // a schema that declares `plugins` keeps loading them as sub-plugins
    const withSub = await load([{ resolve: "with-sub", options: { plugins: ["child"] } }])
    const parent = withSub.find((p) => p.name === "with-sub")!
    expect(parent.subPluginPaths).toEqual(["plugins"])
    expect(parent.pluginOptions.plugins).toMatchObject([{ name: "child", isSubPlugin: true }])
  })
})

describe("gatsby-plugin-page-creator in gatsby-config", () => {
  // as in Gatsby, it replaces the default page creator of src/pages, so `ignore` applies to it
  it("replaces the default page creator of the same directory", async () => {
    freshState()
    const { dir, plugin, load } = site()
    plugin("x")
    const options = { path: path.join(dir, "src/pages"), ignore: ["drafts/**"] }
    const plugins = await load([{ resolve: "gatsby-plugin-page-creator", options }, "x"])
    const creators = plugins.filter((p) => p.name === "page-creator")
    expect(creators.map((p) => p.pluginOptions)).toEqual([expect.objectContaining(options)])
    // where the default one runs: after the plugins of gatsby-config
    expect(plugins.map((p) => p.name).slice(-3)).toEqual([
      "x",
      "page-creator",
      "default-site-plugin",
    ])
    // without `path`, it is src/pages too (resolved from the site directory, the cwd of a build)
    vi.spyOn(process, "cwd").mockReturnValue(dir)
    const noPath = await load([
      { resolve: "gatsby-plugin-page-creator", options: { ignore: ["a"] } },
    ])
    expect(noPath.filter((p) => p.name === "page-creator")).toHaveLength(1)
  })
})
