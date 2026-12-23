import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, expect, it } from "vitest"
import { createServer, normalizePath, type ViteDevServer } from "vite"
import { MdxCompiler } from "../src/compile"
import { normalizeOptions } from "../src/options"
import { mdxVitePlugin } from "../src/vite-plugin"

const cache = new Map<string, unknown>()
const compiler = new MdxCompiler(normalizeOptions({ provider: false }), {
  getNode: () => undefined,
  getNodesByType: () => [],
  pathPrefix: "",
  reporter: {},
  cache: {
    get: async (key) => cache.get(key),
    set: async (key, value) => cache.set(key, value),
  },
  store: { getState: () => ({ config: {} }) },
})

const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "goatly-mdx-")))
let server: ViteDevServer | undefined
afterEach(async () => {
  await server?.close()
  fs.rmSync(directory, { recursive: true, force: true })
})

it("compiles a file outside of the site again when it changes", async () => {
  const root = path.join(directory, "site")
  const file = path.join(directory, "docs", "links.mdx")
  fs.mkdirSync(root)
  fs.mkdirSync(path.dirname(file))
  fs.writeFileSync(file, "# Before\n")
  server = await createServer({
    root,
    configFile: false,
    logLevel: "silent",
    appType: "custom",
    server: { middlewareMode: true, ws: false },
    plugins: [mdxVitePlugin(compiler)],
  })
  const code = async () => {
    const result = await server!.environments.ssr.transformRequest(normalizePath(file))
    return result?.code
  }
  expect(await code()).toContain("Before")
  await expect
    .poll(
      async () => {
        // (written again: the watcher may not be ready for the first change)
        fs.writeFileSync(file, "# After\n")
        return code()
      },
      { timeout: 10_000, interval: 200 },
    )
    .toContain("After")
})
