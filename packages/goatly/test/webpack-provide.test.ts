import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { build, type Rolldown } from "vite"
import { describe, expect, it } from "vitest"
import { webpackProvidePlugin, webpackProvideToInject } from "../src/node/vite/webpack-provide"

// Helsinki's and freeCodeCamp's gatsby-node
const inject = webpackProvideToInject({
  process: "process/browser",
  Buffer: ["buffer", "Buffer"],
  $: ["jquery"],
})

/** the plugin as Vite applies it to an environment */
function forEnvironment(config: Record<string, unknown>) {
  const plugin: any = webpackProvidePlugin(inject)
  return plugin.applyToEnvironment({ config: { mode: "development", define: {}, ...config } })
}

async function transform(config: Record<string, unknown>, code: string, id = "/site/src/a.js") {
  const plugin = forEnvironment({ isBundled: false, ...config })
  const { filter, handler } = plugin.transform
  if (filter.id.exclude.test(id) || !filter.code.test(code)) return null
  return (await handler.call({}, code, id))?.code ?? null
}

describe("webpack's ProvidePlugin (onCreateWebpackConfig)", () => {
  it("imports a module's exports, or one of them, as webpack provides them", () => {
    expect(inject).toEqual({
      process: ["process/browser", "default"],
      Buffer: ["buffer", "Buffer"],
      $: ["jquery", "default"],
    })
  })

  it("imports the provided names in the modules develop serves to the browser", async () => {
    const code = await transform(
      { consumer: "client", define: { "process.env.GATSBY_X": '"x"', __PATH_PREFIX__: '""' } },
      `export const a = [process.nextTick, Buffer.from("b"), $("p"), (process => process)(1)]
export const env = [process.env.GATSBY_X, process.env.NODE_ENV, __PATH_PREFIX__]`,
    )
    expect(code).toContain(`import { default as process } from "process/browser"`)
    expect(code).toContain(`import { Buffer } from "buffer"`)
    expect(code).toContain(`import { default as $ } from "jquery"`)
    // the definitions under a provided name come first, as in webpack and in bundles
    const nodeEnv = JSON.stringify(process.env.NODE_ENV || "development")
    expect(code).toContain(`export const env = [\n\t"x",\n\t${nodeEnv},\n\t__PATH_PREFIX__\n]`)
    // (a binding of the module's own)
    expect(code).toContain("((process) => process)(1)")
    expect(await transform({ consumer: "client" }, "export const a = window.$x")).toBeNull()
    // (Vite's client)
    const viteClient = "/n/node_modules/vite/dist/client/client.mjs"
    expect(await transform({ consumer: "client" }, "process.x", viteClient)).toBeNull()
  })

  it("leaves Node's own globals to Node in SSR", async () => {
    const code = await transform({ consumer: "server" }, "export const a = [process.cwd(), $(1)]")
    expect(code).not.toContain("process/browser")
    expect(code).toContain(`import { default as $ } from "jquery"`)
    const nodeOnly: any = webpackProvidePlugin(
      webpackProvideToInject({ process: "process/browser" }),
    )
    expect(nodeOnly.applyToEnvironment({ config: { consumer: "server" } })).toBe(false)
  })

  it("gives bundles Rolldown's inject, under which the definitions still come first", async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "goatly-provide-")))
    const file = (name: string, code: string) => fs.writeFileSync(path.join(dir, name), code)
    file("shim.cjs", "module.exports = { browser: true, env: {} }")
    file("dep.cjs", "module.exports = () => [process.browser, process.env.NODE_ENV]")
    file("main.js", `import dep from "./dep.cjs"\nexport default [dep(), process.env.GATSBY_X]`)
    const bundle = async (ssr: boolean) => {
      const result = (await build({
        configFile: false,
        root: dir,
        logLevel: "silent",
        define: { "process.env.GATSBY_X": '"x"' },
        plugins: [webpackProvidePlugin(webpackProvideToInject({ process: "./shim.cjs" }))],
        build: {
          write: false,
          minify: false,
          ssr: ssr ? "main.js" : false,
          rolldownOptions: {
            input: "main.js",
            preserveEntrySignatures: "exports-only",
            output: { format: "es" },
          },
        },
      })) as Rolldown.RolldownOutput | Rolldown.RolldownOutput[]
      const output = Array.isArray(result) ? result[0]! : result
      const chunk = output.output.find(
        (o) => o.type === "chunk" && o.isEntry,
      ) as Rolldown.OutputChunk
      const url = `data:text/javascript,${encodeURIComponent(chunk.code)}`
      return (await import(url)).default
    }
    const nodeEnv = process.env.NODE_ENV || "production"
    try {
      expect(await bundle(false)).toEqual([[true, nodeEnv], "x"])
      // (Node's process: not a browser)
      expect(await bundle(true)).toEqual([[undefined, nodeEnv], "x"])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
