import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { build } from "vite"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { CoreUtilsStorage } from "../src/node/compat/core-utils-storage"
import { coreUtilsLmdbPlugin } from "../src/node/vite/core-utils"
import { executable, makeNoLmdbSite, runtimes, siteEnv } from "./no-lmdb-fixture"

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "goatly-core-utils-ssr-")))
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))
// (as in a site, the bundle has a node_modules above it: without one, Bun installs from npm what
// the bundle's optional requires cannot resolve, e.g. supports-color – auto-install)
fs.mkdirSync(path.join(tmp, "node_modules"))

/** the render bundle's use of gatsby-core-utils (file URL), in the main thread and in a worker */
const RUN_SCRIPT = `import { Worker, isMainThread, workerData, parentPort } from "node:worker_threads"
const file = isMainThread ? process.argv[2] : workerData
const bundle = await import(file)
const result = { digest: bundle.digest(), mutex: await bundle.mutex() }
if (isMainThread) {
  const worker = await new Promise((resolve, reject) => {
    const w = new Worker(new URL(import.meta.url), { workerData: file })
    w.on("message", resolve)
    w.on("error", reject)
  })
  console.log(JSON.stringify({ main: result, worker }))
} else parentPort.postMessage(result)
`

/** an SSR build that bundles the site's gatsby-core-utils (as goatly's does: noExternal) */
async function buildBundle(siteDir: string, mode: CoreUtilsStorage): Promise<string> {
  const outDir = path.join(tmp, `out-${mode}`)
  const coreUtils = path.join(siteDir, "node_modules", "gatsby-core-utils", "dist")
  const entry = path.join(tmp, `entry-${mode}.mjs`)
  fs.writeFileSync(
    entry,
    `import { createContentDigest } from ${JSON.stringify(path.join(coreUtils, "index.mjs"))}
import { createMutex } from ${JSON.stringify(path.join(coreUtils, "mutex.mjs"))}
export const digest = () => createContentDigest("x")
export async function mutex() {
  const m = createMutex("k", 50)
  await m.acquire()
  await m.release()
  return "ok"
}
`,
  )
  await build({
    root: siteDir,
    logLevel: "silent",
    configFile: false,
    publicDir: false,
    plugins: [coreUtilsLmdbPlugin(() => mode)],
    ssr: { noExternal: true },
    build: {
      ssr: entry,
      outDir,
      emptyOutDir: true,
      minify: false,
      rolldownOptions: { output: { format: "esm" } },
    },
  })
  return path.join(
    outDir,
    fs.readdirSync(outDir).find((f) => /\.m?js$/.test(f))!,
  )
}

describe("gatsby-core-utils in the SSR bundle", () => {
  let site: string
  beforeAll(() => {
    site = makeNoLmdbSite(path.join(tmp, "site"), { lmdb: "absent" })
  })

  describe("sqlite mode", () => {
    let bundle: string
    beforeAll(async () => {
      bundle = await buildBundle(site, "sqlite")
    })

    it("bundles goatly's store instead of lmdb", () => {
      const code = fs.readFileSync(bundle, "utf8")
      expect(code).not.toContain("node_modules/lmdb/")
      expect(code).not.toMatch(/__require\(["'`]lmdb["'`]\)/)
      expect(code).toContain("requireBuiltin")
    })

    for (const runtime of runtimes)
      it(`works without goatly's hooks, in the main thread and in a worker, on ${runtime}`, () => {
        const cwd = path.join(tmp, `run-${runtime}`)
        fs.mkdirSync(cwd, { recursive: true })
        const script = path.join(tmp, "run.mjs")
        fs.writeFileSync(script, RUN_SCRIPT)
        const child = spawnSync(executable(runtime), [script, pathToFileURL(bundle).href], {
          cwd,
          encoding: "utf8",
          env: siteEnv(),
        })
        expect(child.status, child.stderr).toBe(0)
        const result = JSON.parse(child.stdout.trim().split("\n").at(-1)!)
        expect(result.main).toEqual({ digest: expect.any(String), mutex: "ok" })
        expect(result.worker).toEqual(result.main)
        expect(fs.existsSync(path.join(cwd, ".cache", "data", "gatsby-core-utils.sqlite"))).toBe(
          true,
        )
      })
  })

  it("keeps gatsby-core-utils' require of lmdb in lmdb mode", async () => {
    const code = fs.readFileSync(await buildBundle(site, "lmdb"), "utf8")
    expect(code).toMatch(/__require\(["'`]lmdb["'`]\)/)
    expect(code).not.toContain("requireBuiltin")
  })
})
