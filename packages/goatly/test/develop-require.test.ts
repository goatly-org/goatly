import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { goatlyVitePlugin } from "../src/node/vite/plugin"
import { normalizeConfig } from "../src/node/config"
import { store } from "../src/node/redux"
import { slash } from "../src/node/utils/paths"
import { freshState } from "./helpers"

describe("goatly Vite plugin (develop): the modules that require a source file", () => {
  let dir: string
  beforeEach(() => {
    freshState()
    dir = slash(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "goatly-requirers-"))))
    store.dispatch({ type: "SET_PROGRAM", payload: { directory: dir } } as any)
    store.dispatch({ type: "SET_SITE_CONFIG", payload: normalizeConfig({}) } as any)
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  /** `client`: the browser's environment and its dependency optimizer, else server rendering's */
  function develop(client?: { depsOptimizer: unknown }) {
    const plugin: any = goatlyVitePlugin({
      command: "develop",
      buildHash: "x",
      devSSR: true,
      getStaticQueryResult: () => null,
    })
    plugin.configResolved({ command: "serve", define: {} })
    const invalidated: string[] = []
    const environment = {
      name: client ? "client" : "ssr",
      config: { consumer: client ? "client" : "server" },
      depsOptimizer: client?.depsOptimizer,
      moduleGraph: {
        getModuleById: (id: string) => ({ id }),
        invalidateModule: (mod: { id: string }) => invalidated.push(path.basename(mod.id)),
      },
    }
    const context = {
      environment,
      resolve: async (spec: string, importer: string) => ({
        id: slash(path.resolve(path.dirname(importer), spec)),
      }),
      error(e: Error) {
        throw e
      },
    }
    const write = (name: string, code: string, time?: Date) => {
      fs.writeFileSync(`${dir}/${name}`, code)
      if (time) fs.utimesSync(`${dir}/${name}`, time, time)
    }
    /** what the dev server does when it reads a module: the file's content, or `code` */
    const transform = async (name: string, code?: string) =>
      (
        await plugin.transform.handler.call(
          context,
          code ?? fs.readFileSync(`${dir}/${name.split("?")[0]}`, "utf8"),
          `${dir}/${name}`,
        )
      )?.code as string | undefined
    let timestamp = 0
    const hotUpdate = (name: string, read: () => Promise<string>) =>
      plugin.hotUpdate.handler({
        type: "update",
        file: `${dir}/${name}`,
        timestamp: ++timestamp,
        read,
        server: { environments: { ssr: environment } },
      })
    return { invalidated, write, transform, hotUpdate }
  }

  const esModule = `export default function h() {}\n`
  const commonJs = `module.exports = function h() {}\n`

  it("reads a file again that the dev server found in its other form, whatever its time", async () => {
    const { invalidated, write, transform } = develop()
    // (a file system that keeps whole seconds: both saves have the same time)
    const time = new Date(Math.floor(Date.now() / 1000) * 1000)
    write("a.js", `export const viaRequire = () => require("./h.js")\n`)
    write("h.js", esModule, time)
    expect(await transform("a.js")).toContain("__goatly_es_module(")
    write("h.js", commonJs, time)
    await transform("h.js")
    expect(invalidated).toEqual(["a.js"])
    const again = await transform("a.js")
    expect(again).toContain("__goatly_interop(")
    expect(again).not.toContain("__goatly_es_module(")
    // (and that was it: the file is not in another form than the new call was written for)
    await transform("h.js")
    expect(invalidated).toEqual(["a.js"])
  })

  it("doesn't take what ?raw makes of a required CommonJS file for the file in its other form", async () => {
    const { invalidated, write, transform } = develop()
    write("cjs.js", `module.exports = { x: 1 }\n`)
    write("page.js", `import raw from "./cjs.js?raw"\nexport const cjs = require("./cjs.js")\n`)
    expect(await transform("page.js")).toContain("__goatly_interop(")
    await transform("cjs.js")
    await transform("cjs.js?raw", `export default "module.exports = { x: 1 }\\n"`)
    await transform("cjs.js?url", `export default "/cjs.js"`)
    expect(invalidated).toEqual([])
  })

  it("rewrites the calls for a changed file whatever it contains when the change is reported", async () => {
    const { invalidated, write, transform, hotUpdate } = develop()
    write("a.js", `export const viaRequire = () => require("./h.js")\n`)
    write("h.js", esModule)
    expect(await transform("a.js")).toContain("__goatly_es_module(")
    // two saves, of which the file watcher reports the first: that one keeps the file's form
    write("h.js", `${esModule}// edited\n`)
    await hotUpdate("h.js", async () => "")
    expect(invalidated).toEqual(["a.js"])
    write("h.js", commonJs)
    expect(await transform("a.js")).toContain("__goatly_interop(")
  })

  it("rewrites the calls once more for a required file that a save emptied first", async () => {
    const { invalidated, write, transform, hotUpdate } = develop()
    write("a.js", `export const viaRequire = () => require("./h.js")\n`)
    write("h.js", commonJs)
    expect(await transform("a.js")).toContain("__goatly_interop(")
    // the file watcher reports the save while the file is empty
    write("h.js", "")
    let written!: () => void
    const read = () => new Promise<string>((resolve) => (written = () => resolve(commonJs)))
    const handled = hotUpdate("h.js", read)
    expect(invalidated).toEqual(["a.js"])
    // a request in the meantime: the call is rewritten for an empty file, which is an ES module
    expect(await transform("a.js")).toContain("__goatly_es_module(")
    write("h.js", commonJs)
    written()
    await handled
    expect(invalidated).toEqual(["a.js", "a.js"])
    expect(await transform("a.js")).toContain("__goatly_interop(")
  })

  it("waits for the content of an empty file only when a module requires it", async () => {
    const { write, transform, hotUpdate } = develop()
    const read = vi.fn(async () => "")
    write("empty.css", "")
    write("empty.js", "")
    await hotUpdate("empty.css", read)
    await hotUpdate("empty.js", read)
    expect(read).not.toHaveBeenCalled()
    write("a.js", `export const viaRequire = () => require("./empty.js")\n`)
    await transform("a.js")
    await hotUpdate("empty.js", read)
    expect(read).toHaveBeenCalledTimes(1)
    // (and for its next change too, before the module that requires it is transformed again)
    await hotUpdate("empty.js", read)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it("gives require() of a dependency that the browser gets as an ES module webpack's interop", async () => {
    const deps = `${dir}/.cache/vite/deps`
    fs.mkdirSync(`${dir}/node_modules/esm`, { recursive: true })
    fs.mkdirSync(`${dir}/node_modules/cjs`, { recursive: true })
    const write = (name: string, code: string) => fs.writeFileSync(`${dir}/${name}`, code)
    write("node_modules/esm/index.js", `export default function h() {}\nexport const named = 1\n`)
    write("node_modules/cjs/index.js", commonJs)
    const depsOptimizer = {
      metadata: {
        depInfoList: [
          {
            id: "esm",
            file: `${deps}/esm.js`,
            src: `${dir}/node_modules/esm/index.js`,
            needsInterop: false,
          },
          {
            id: "cjs",
            file: `${deps}/cjs.js`,
            src: `${dir}/node_modules/cjs/index.js`,
            needsInterop: true,
          },
          // discovered while the server runs, and not bundled yet: by its entry
          { id: "new", file: `${deps}/new.js`, src: `${dir}/node_modules/esm/index.js` },
        ],
      },
    }
    // a plugin's file (Babel's `_interopRequireDefault(require("outdent"))`): pre-bundled
    // dependencies, and dependencies served as they are (imports of plugin packages' files)
    write(
      "wrap.js",
      [
        `exports.a = require("./.cache/vite/deps/esm.js?v=1")`,
        `exports.b = require("./.cache/vite/deps/cjs.js?v=1")`,
        `exports.c = require("./.cache/vite/deps/new.js?v=1")`,
        `exports.d = require("./node_modules/esm/index.js")`,
        `exports.e = require("./node_modules/cjs/index.js")`,
      ].join("\n"),
    )
    const helpers = (code: string | undefined) =>
      [...code!.matchAll(/= (__goatly_\w+)\(__goatly_req_\d+__ns\)/g)].map((m) => m[1])
    const esm = "__goatly_es_dependency"
    const cjs = "__goatly_interop"
    expect(helpers(await develop({ depsOptimizer }).transform("wrap.js"))).toEqual([
      esm,
      cjs,
      esm,
      esm,
      cjs,
    ])
    // server rendering: Node loads dependencies, and the module runner's interop applies
    expect(helpers(await develop().transform("wrap.js"))).toEqual([cjs, cjs, cjs, cjs, cjs])
  })
})
