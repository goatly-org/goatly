import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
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

  describe("lmdb mode", () => {
    let bundle: string
    beforeAll(async () => {
      // (lmdb mode needs lmdb: the real one)
      bundle = await buildBundle(
        makeNoLmdbSite(path.join(tmp, "site-lmdb"), { lmdb: "link-real" }),
        "lmdb",
      )
    })

    it("keeps gatsby-core-utils' require of lmdb instead of inlining lmdb's JS", () => {
      const code = fs.readFileSync(bundle, "utf8")
      expect(code).toMatch(/__require\(["'`][^"'`]*lmdb(?:[\\/]+)dist(?:[\\/]+)index\.cjs["'`]\)/)
      expect(code).not.toContain("node-gyp-build")
      expect(code).not.toContain("ordered-binary")
      expect(code).not.toContain("requireBuiltin")
    })

    // (from a directory where no gatsby is found: gatsby-core-utils' get-lmdb then requires lmdb
    // itself, as with goatly installed without the alias; lmdb mode is Node.js only)
    it("opens lmdb without goatly's hooks, in the main thread and in a worker", () => {
      const cwd = path.join(tmp, "run-lmdb")
      fs.mkdirSync(cwd, { recursive: true })
      const script = path.join(tmp, "run.mjs")
      fs.writeFileSync(script, RUN_SCRIPT)
      const child = spawnSync(process.execPath, [script, pathToFileURL(bundle).href], {
        cwd,
        encoding: "utf8",
        env: siteEnv(),
      })
      expect(child.status, child.stderr).toBe(0)
      const result = JSON.parse(child.stdout.trim().split("\n").at(-1)!)
      expect(result.main).toEqual({ digest: expect.any(String), mutex: "ok" })
      expect(result.worker).toEqual(result.main)
      const data = path.join(cwd, ".cache", "data")
      expect(fs.existsSync(path.join(data, "gatsby-core-utils", "data.mdb"))).toBe(true)
      expect(fs.existsSync(path.join(data, "gatsby-core-utils.sqlite"))).toBe(false)
    })
  })

  /**
   * The SSR plugin's mode where goatly's hooks may not be registered (the built package): the
   * mode the hooks were registered with, else GOATLY_CORE_UTILS_STORAGE (e.g. a process forked by
   * the main thread, which inherits its environment and its .env files' variables)
   */
  const MODE_SCRIPT = `const dist = ${JSON.stringify(
    pathToFileURL(fileURLToPath(new URL("../dist/node/", import.meta.url))).href,
  )}
const hooks = await import(dist + "compat/module-hooks.js")
const { coreUtilsLmdbPlugin } = await import(dist + "vite/core-utils.js")
const parent = "/site/node_modules/gatsby-core-utils/dist/utils/get-storage.js"
const resolve = () => coreUtilsLmdbPlugin().resolveId("./get-lmdb", parent, { ssr: true })
const before = { mode: hooks.getCoreUtilsStorage(), shim: resolve() === hooks.coreUtilsShimFile() }
if (process.argv[2] === "register") hooks.registerGatsbyModuleHooks({ build: true })
const after = { mode: hooks.getCoreUtilsStorage(), shim: resolve() === hooks.coreUtilsShimFile() }
console.log(JSON.stringify({ before, after }))
`

  const modeIn = (env: string | undefined, register = false) => {
    const script = path.join(tmp, "mode.mjs")
    fs.writeFileSync(script, MODE_SCRIPT)
    const child = spawnSync(process.execPath, [script, register ? "register" : ""], {
      cwd: tmp,
      encoding: "utf8",
      env: siteEnv({ GOATLY_CORE_UTILS_STORAGE: env }),
    })
    expect(child.status, child.stderr).toBe(0)
    return JSON.parse(child.stdout.trim().split("\n").at(-1)!)
  }

  it("follows GOATLY_CORE_UTILS_STORAGE in a process without goatly's hooks", () => {
    const sqlite = { mode: "sqlite", shim: true }
    const lmdb = { mode: "lmdb", shim: false }
    expect(modeIn("lmdb")).toEqual({ before: lmdb, after: lmdb })
    expect(modeIn(" LMDB ")).toEqual({ before: lmdb, after: lmdb })
    expect(modeIn(undefined)).toEqual({ before: sqlite, after: sqlite })
    expect(modeIn("sqlite")).toEqual({ before: sqlite, after: sqlite })
    // (an invalid value: the main thread stops before it starts any other process)
    expect(modeIn("true")).toEqual({ before: sqlite, after: sqlite })
    expect(modeIn("lmdb", true)).toEqual({ before: lmdb, after: lmdb })
  })

  /** the mode it gives the threads and processes it starts, once the variable changed */
  const ENV_SCRIPT = `const hooks = await import(${JSON.stringify(
    pathToFileURL(fileURLToPath(new URL("../dist/node/compat/module-hooks.js", import.meta.url)))
      .href,
  )})
hooks.registerGatsbyModuleHooks({ build: true })
// (e.g. gatsby-config, loaded after the registration)
process.env.GOATLY_CORE_UTILS_STORAGE = process.argv[2]
console.log(hooks.coreUtilsStorageEnv().GOATLY_CORE_UTILS_STORAGE)
`

  it("gives the query workers and the bundler's process its own mode, not a later value", () => {
    const script = path.join(tmp, "env.mjs")
    fs.writeFileSync(script, ENV_SCRIPT)
    const startedWith = (env: string | undefined, later: string) => {
      const child = spawnSync(process.execPath, [script, later], {
        cwd: tmp,
        encoding: "utf8",
        env: siteEnv({ GOATLY_CORE_UTILS_STORAGE: env }),
      })
      expect(child.status, child.stderr).toBe(0)
      return child.stdout.trim().split("\n").at(-1)
    }
    expect(startedWith(undefined, "lmdb")).toBe("sqlite")
    expect(startedWith("lmdb", "sqlite")).toBe("lmdb")
  })
})
