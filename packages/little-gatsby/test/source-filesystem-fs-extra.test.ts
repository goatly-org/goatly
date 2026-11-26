import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"
import { afterAll, describe, expect, it } from "vitest"
import { mapFsExtraSpecifier } from "../src/node/compat/module-hooks"

const pkg = fileURLToPath(new URL("..", import.meta.url))
const blog = fileURLToPath(new URL("../../../examples/blog", import.meta.url))
const sourceFilesystem = path.dirname(
  createRequire(path.join(blog, "package.json")).resolve("gatsby-source-filesystem/package.json"),
)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lg-source-filesystem-fs-extra-"))
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

/**
 * What gatsby-source-filesystem's files get for `require("fs-extra")` and the nodes createFileNode
 * makes (the built package – run `pnpm build` first). `<root> <hooks: 0|1>`
 */
const SCRIPT = `import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
const [root, hooks] = process.argv.slice(2)
if (hooks === "1") {
  const { registerGatsbyModuleHooks } = await import(${JSON.stringify(
    pathToFileURL(path.join(pkg, "dist/node/compat/module-hooks.js")).href,
  )})
  registerGatsbyModuleHooks({ build: true })
}
const plugin = ${JSON.stringify(sourceFilesystem)}
const require = createRequire(path.join(plugin, "index.js"))
const { createFileNode } = require("./create-file-node")
const { loadNodeContent } = require("./index.js")
const fsExtra = require("fs-extra")
const real = require(fs.realpathSync(path.join(plugin, "..", "fs-extra")))
// (a cache hit, and reads of another file: reading a.md can change its atime for the next run)
const keys = []
const cache = { get: async (key) => (keys.push(key), "digest"), set: async () => {} }
const options = { path: root, name: "test" }
const nodes = [
  await createFileNode(path.join(root, "a.md"), (p) => "id:" + p, options, cache),
  await createFileNode(path.join(root, "dir"), (p) => "id:" + p, options, cache),
]
const missing = await fsExtra.stat(path.join(root, "missing")).catch((e) => [e.code, e.message])
const withCallback = await new Promise((resolve) =>
  fsExtra.stat(path.join(root, "a.md"), (err, stats) => resolve([err, stats.size])),
)
const withOptions = typeof (await fsExtra.stat(path.join(root, "a.md"), { bigint: true })).size
console.log(JSON.stringify({
  // (another fs-extra, and another stat)
  shimmed: [fsExtra !== real, fsExtra.stat !== real.stat],
  sameMembers: Object.keys(fsExtra).join() === Object.keys(real).join() &&
    Object.keys(real).every((k) => k === "stat" || fsExtra[k] === real[k]),
  nodes,
  keys,
  content: await loadNodeContent({ absolutePath: path.join(root, "b.md") }),
  missing,
  withCallback,
  withOptions,
}))
`

describe("gatsby-source-filesystem's fs-extra", () => {
  it("is replaced for the plugin's own files only", () => {
    const shim = path.join(pkg, "dist", "node", "compat", "source-filesystem-fs-extra.js")
    const real = "/site/node_modules/fs-extra/lib/index.js"
    for (const parent of [
      "/site/node_modules/gatsby-source-filesystem/create-file-node.js",
      "C:\\site\\node_modules\\gatsby-source-filesystem\\index.js",
      "file:///site/node_modules/.pnpm/gatsby-source-filesystem@5.16.0_gatsby@5.16.0/node_modules/gatsby-source-filesystem/extend-file-node.js",
    ])
      expect(
        mapFsExtraSpecifier("fs-extra", parent, () => real),
        parent,
      ).toBe(shim)
    const unresolved = () => {
      throw new Error("not resolved")
    }
    for (const [specifier, parent] of [
      ["fs-extra", "/site/node_modules/gatsby-core-utils/dist/index.js"],
      ["fs-extra", "/site/node_modules/gatsby-source-filesystem/node_modules/dep/index.js"],
      ["fs-extra", "/site/node_modules/gatsby-source-filesystem-x/index.js"],
      ["fs-extra", undefined],
      ["fs", "/site/node_modules/gatsby-source-filesystem/create-file-node.js"],
      ["fs-extra/lib/fs", "/site/node_modules/gatsby-source-filesystem/create-file-node.js"],
    ])
      expect(mapFsExtraSpecifier(specifier!, parent, unresolved), parent).toBeUndefined()
    // another copy of the plugin with another fs-extra keeps its own
    const other = "/site/node_modules/x/node_modules/gatsby-source-filesystem/index.js"
    expect(mapFsExtraSpecifier("fs-extra", other, () => "/other/fs-extra/lib/index.js")).toBe(
      undefined,
    )
    expect(mapFsExtraSpecifier("fs-extra", other, () => real)).toBe(shim)
  })

  const root = path.join(tmp, "site")
  fs.mkdirSync(path.join(root, "dir"), { recursive: true })
  fs.writeFileSync(path.join(root, "a.md"), "# a\n")
  fs.writeFileSync(path.join(root, "b.md"), "# b\n")
  const script = path.join(tmp, "create-file-node.mjs")
  fs.writeFileSync(script, SCRIPT)
  const bunInstalled = spawnSync("bun", ["--version"]).status === 0
  for (const runtime of bunInstalled ? ["node", "bun"] : ["node"]) {
    it(`gives createFileNode the same nodes as fs-extra on ${runtime}`, () => {
      const run = (hooks: string) =>
        JSON.parse(
          execFileSync(runtime === "node" ? process.execPath : "bun", [script, root, hooks], {
            cwd: blog,
            encoding: "utf8",
            // as in a site: without pnpm's NODE_PATH (node_modules/.pnpm/node_modules)
            env: { ...process.env, NODE_PATH: undefined },
          }),
        )
      const { shimmed: before, ...expected } = run("0")
      const { shimmed: after, ...actual } = run("1")
      expect([before, after]).toEqual([
        [false, false],
        [true, true],
      ])
      expect(actual).toEqual(expected)
      expect(expected.sameMembers).toBe(true)
      expect(expected.nodes[0].internal).toMatchObject({ type: "File", contentDigest: "digest" })
      expect(expected.nodes[1].internal.type).toBe("Directory")
      expect(expected.keys).toHaveLength(1)
      expect(expected.content).toBe("# b\n")
      expect(expected.missing[0]).toBe("ENOENT")
      expect(expected.withCallback).toEqual([null, 4])
      expect(expected.withOptions).toBe("bigint")
    })
  }
})
