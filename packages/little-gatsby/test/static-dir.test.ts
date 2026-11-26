import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it, vi } from "vitest"
import { normalizeConfig } from "../src/node/config"
import { store } from "../src/node/redux"
import { createViteConfig } from "../src/node/vite/config"
import { staticDirPlugin } from "../src/node/vite/static-dir"
import { freshState } from "./helpers"

describe("static/ copy of the client build", () => {
  // (a site with static/ and a record, copied like the client build copies it)
  const site = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-static-dir-"))
    const record = path.join(root, "copies.json")
    const plugin = staticDirPlugin(record) as any
    const ctx = {
      environment: {
        config: {
          root,
          publicDir: path.join(root, "static"),
          build: { write: true, outDir: "public", assetsDir: "assets" },
        },
      },
    }
    const copy = async () => {
      plugin.buildStart.call(ctx)
      await plugin.renderStart.handler.call(ctx)
    }
    const write = (file: string, content: string) => {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
      fs.writeFileSync(path.join(root, file), content)
      fs.utimesSync(path.join(root, file), 1_700_000_000, 1_700_000_000)
    }
    // (a file that is not written again keeps its inode and ctime)
    const written = (file: string) => {
      const { ino, ctimeMs } = fs.statSync(path.join(root, file))
      return [ino, ctimeMs]
    }
    // (ctime is coarse: a copy written in the same tick as its source is copied again)
    const tick = () => new Promise((resolve) => setTimeout(resolve, 50))
    return { root, record, plugin, copy, write, written, tick }
  }

  it("is done before the bundle is written, so bundle files replace static/ files of the same name", async () => {
    const { root, plugin, copy, write } = site()
    try {
      write("static/a.txt", "a")
      // (before Vite's own renderStart hooks, like its copyPublicDir)
      expect(plugin.renderStart.order).toBe("pre")
      await copy()
      expect(fs.readFileSync(path.join(root, "public/a.txt"), "utf8")).toBe("a")
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("records skipped and copied files for the next copy, but not the files of the assets dir", async () => {
    const { root, record, copy, write, written, tick } = site()
    try {
      write("static/skipped.txt", "a")
      write("static/copied.txt", "b")
      write("static/assets/logo.svg", "<svg/>")
      await tick()
      await copy()
      write("static/copied.txt", "c")
      // (the build empties public/assets before the client build)
      fs.rmSync(path.join(root, "public/assets"), { recursive: true })
      await tick()
      await copy()
      const copies = [
        written("public/skipped.txt"),
        written("public/copied.txt"),
        written("copies.json"),
      ]
      fs.rmSync(path.join(root, "public/assets"), { recursive: true })
      await tick()
      await copy()
      expect([
        written("public/skipped.txt"),
        written("public/copied.txt"),
        written("copies.json"),
      ]).toEqual(copies)
      expect(fs.readFileSync(path.join(root, "public/copied.txt"), "utf8")).toBe("c")
      expect(fs.readFileSync(path.join(root, "public/assets/logo.svg"), "utf8")).toBe("<svg/>")
      expect(Object.keys(JSON.parse(fs.readFileSync(record, "utf8"))).sort()).toEqual([
        "copied.txt",
        "skipped.txt",
      ])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("copies a file again whose source was switched to another tree during the copy and back", async () => {
    const { root, copy, write, tick } = site()
    // (static/d is a symlink to a release, switched like a deploy)
    const release = (name: string) => {
      fs.mkdirSync(path.join(root, "static"), { recursive: true })
      fs.symlinkSync(`../${name}`, path.join(root, "static/next"))
      fs.renameSync(path.join(root, "static/next"), path.join(root, "static/d"))
    }
    const copyFile = fs.promises.copyFile
    const spy = vi.spyOn(fs.promises, "copyFile").mockImplementationOnce(async (from, to) => {
      release("rel2")
      return copyFile(from, to)
    })
    try {
      write("rel1/a.txt", "v1")
      write("rel2/a.txt", "v2")
      release("rel1")
      await tick()
      await copy()
      spy.mockRestore()
      expect(fs.readFileSync(path.join(root, "public/d/a.txt"), "utf8")).toBe("v2")
      release("rel1")
      await copy()
      expect(fs.readFileSync(path.join(root, "public/d/a.txt"), "utf8")).toBe("v1")
    } finally {
      spy.mockRestore()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("is left to Vite when the site's Vite config sets build.copyPublicDir", async () => {
    const ctx = {
      command: "build" as const,
      buildHash: "",
      devSSR: false,
      getStaticQueryResult: () => undefined,
    }
    const copy = async (vite?: object) => {
      freshState()
      store.dispatch({ type: "SET_SITE_CONFIG", payload: normalizeConfig({ vite }) })
      const config = await createViteConfig({ stage: "build-javascript", ctx })
      const plugins = (config.plugins as any[]).flat(Infinity).map((p) => p?.name)
      return [config.build?.copyPublicDir, plugins.includes("little-gatsby:static-dir")]
    }
    expect(await copy()).toEqual([false, true])
    expect(await copy({ build: { copyPublicDir: true } })).toEqual([true, false])
    expect(await copy({ build: { copyPublicDir: false } })).toEqual([false, false])
  })
})
