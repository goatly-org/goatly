import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it, vi } from "vitest"
import type { CoreUtilsStorage } from "../src/node/compat/core-utils-storage"
import { freshState } from "./helpers"

const storage = vi.hoisted(() => ({ mode: "sqlite" as CoreUtilsStorage }))
vi.mock("../src/node/compat/module-hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/node/compat/module-hooks")>()),
  getCoreUtilsStorage: () => storage.mode,
}))

const { deleteCaches } = await import("../src/node/bootstrap")
const { closeCaches } = await import("../src/node/cache")
const { store } = await import("../src/node/redux")
const { createViteConfig } = await import("../src/node/vite/config")

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "goatly-core-utils-wiring-")))
afterAll(() => {
  closeCaches()
  fs.rmSync(tmp, { recursive: true, force: true })
})

/** where the build uses gatsby-core-utils' storage mode (module-hooks' getCoreUtilsStorage) */
describe("gatsby-core-utils' storage in the build", () => {
  const deleteData = {
    sqlite: "deletes all of it",
    lmdb: "keeps gatsby-core-utils' LMDB database, which may be open (as Gatsby does)",
  }
  for (const [mode, behaviour] of Object.entries(deleteData) as [CoreUtilsStorage, string][])
    it(`deleting the cache's data ${behaviour} in ${mode} mode`, () => {
      storage.mode = mode
      const data = path.join(tmp, mode, ".cache", "data")
      fs.mkdirSync(path.join(data, "gatsby-core-utils"), { recursive: true })
      fs.writeFileSync(path.join(data, "gatsby-core-utils", "data.mdb"), "x")
      fs.writeFileSync(path.join(data, "gatsby-core-utils.sqlite"), "x")
      deleteCaches(path.dirname(data), ["data"])
      closeCaches()
      expect(fs.existsSync(path.join(data, "gatsby-core-utils.sqlite"))).toBe(false)
      expect(fs.existsSync(path.join(data, "gatsby-core-utils", "data.mdb"))).toBe(mode === "lmdb")
    })

  it("maps gatsby-core-utils' get-lmdb in the SSR build", async () => {
    freshState()
    store.dispatch({ type: "SET_PROGRAM", payload: { directory: path.join(tmp, "site") } })
    const config = await createViteConfig({ stage: "build-html", ctx: {} as any })
    const names = (config.plugins ?? [])
      .flat(Infinity as 1)
      .map((plugin) => (plugin as { name?: string } | null)?.name)
    expect(names).toContain("goatly:core-utils-lmdb")
  })
})
