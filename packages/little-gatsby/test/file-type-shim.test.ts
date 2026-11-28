import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { afterAll, describe, expect, it } from "vitest"
import { mapInternalSpecifier } from "../src/node/compat/module-hooks"

const pkg = fileURLToPath(new URL("..", import.meta.url))
const blog = fileURLToPath(new URL("../../../examples/blog", import.meta.url))
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lg-file-type-"))
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

/**
 * In a site's process (the built package – run `pnpm build` first): gatsby-source-filesystem's
 * `require("file-type").fromBuffer`, and gatsby-core-utils' fetchRemoteFile guessing the extension
 * of a download without one (`fileType.fromFile`). (Through require, as Gatsby plugins use it: the
 * ESM build of gatsby-core-utils does not load in Node, its imports have no file extensions.)
 */
const SCRIPT = `import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { createRequire } from "node:module"
const [root] = process.argv.slice(2)
const { registerGatsbyModuleHooks } = await import(${JSON.stringify(
  pathToFileURL(path.join(pkg, "dist/node/compat/module-hooks.js")).href,
)})
registerGatsbyModuleHooks({ build: true })
globalThis.__GATSBY = { root }
const sourceFilesystem = fs.realpathSync(
  path.join(process.cwd(), "node_modules/gatsby-source-filesystem/package.json"),
)
const require = createRequire(sourceFilesystem)
const png = Buffer.from("89504e470d0a1a0a0000000d494844520000000100000001080600000000", "hex")
const fileType = createRequire(path.join(path.dirname(sourceFilesystem), "create-file-node-from-buffer.js"))("file-type")
const fromBuffer = await fileType.fromBuffer(png)
const server = http.createServer((req, res) => res.end(png))
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
try {
  const { fetchRemoteFile } = require("gatsby-core-utils")
  const url = "http://127.0.0.1:" + server.address().port + "/image"
  const file = await fetchRemoteFile({ url, directory: path.join(root, "files"), cacheKey: "1" })
  console.log(JSON.stringify({ fromBuffer, file: path.basename(file) }))
} finally {
  server.close()
}
`

describe("file-type for gatsby-core-utils and gatsby-source-filesystem", () => {
  it("is replaced for those packages only", () => {
    const shim = path.join(pkg, "dist", "node", "compat", "file-type-shim.js")
    for (const parent of [
      "/site/node_modules/gatsby-core-utils/dist/fetch-remote-file.js",
      "file:///site/node_modules/.pnpm/gatsby-core-utils@4.16.0/node_modules/gatsby-core-utils/dist/fetch-remote-file.mjs",
      "/site/node_modules/gatsby-source-filesystem/create-file-node-from-buffer.js",
      "C:\\site\\node_modules\\gatsby-source-filesystem\\create-file-node-from-buffer.js",
    ])
      expect(mapInternalSpecifier("file-type", parent), parent).toBe(shim)
    expect(mapInternalSpecifier("file-type", "/site/node_modules/other/index.js")).toBe(undefined)
    expect(mapInternalSpecifier("file-type", undefined)).toBe(undefined)
  })

  const bunInstalled = spawnSync("bun", ["--version"]).status === 0
  for (const runtime of bunInstalled ? ["node", "bun"] : ["node"])
    it(`detects file types with the API of file-type 16 on ${runtime}`, () => {
      const script = path.join(tmp, "file-type.mjs")
      fs.writeFileSync(script, SCRIPT)
      const root = path.join(tmp, runtime)
      const result = JSON.parse(
        execFileSync(runtime === "node" ? process.execPath : "bun", [script, root], {
          cwd: blog,
          encoding: "utf8",
          // as in a site: without pnpm's NODE_PATH (node_modules/.pnpm/node_modules)
          env: { ...process.env, NODE_PATH: undefined },
        }),
      )
      expect(result).toEqual({ fromBuffer: { ext: "png", mime: "image/png" }, file: "image.png" })
    })
})
