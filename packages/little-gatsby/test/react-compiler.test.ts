import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  createReactCompilerTransform,
  detectReactCompilerTarget,
  findReactCompilerBabelRegistration,
  findReactCompilerInBabelConfig,
  fromBabelPluginOptions,
  resetReactCompilerState,
  resolveReactCompiler,
  resolveReactCompilerOptions,
  validateReactCompilerConfig,
} from "../src/node/vite/react-compiler"
import { littleGatsbyVitePlugin } from "../src/node/vite/plugin"
import { normalizeConfig } from "../src/node/config"
import { store } from "../src/node/redux"
import { reporter } from "../src/node/reporter"
import { freshState } from "./helpers"

const COMPONENT = `import { useState } from "react"
export function Counter({ label }: { label: string }) {
  const [n, setN] = useState(0)
  const items = [label, n].map((x) => <li key={String(x)}>{x}</li>)
  return <ul onClick={() => setN(n + 1)}>{items}</ul>
}
`
const BAD_REF = `import { useRef } from "react"
export function Bad() { const r = useRef(0); r.current = 1; return <p>bad</p> }
`

const tmpDirs: string[] = []
function tmpSite(files: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-react-compiler-"))
  tmpDirs.push(dir)
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  return dir
}

function setSite(directory: string, config: Record<string, unknown> = {}) {
  store.dispatch({ type: "SET_PROGRAM", payload: { directory } } as any)
  store.dispatch({ type: "SET_SITE_CONFIG", payload: normalizeConfig(config) } as any)
}

const resolved = (config: Parameters<typeof resolveReactCompilerOptions>[0] = true) =>
  resolveReactCompilerOptions(config, { stage: "build-javascript", target: "19", source: "test" })

beforeEach(() => {
  freshState()
  resetReactCompilerState()
})
afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe("reactCompiler option", () => {
  it("validates the option", () => {
    expect(validateReactCompilerConfig(undefined)).toEqual([])
    expect(validateReactCompilerConfig(true)).toEqual([])
    expect(validateReactCompilerConfig({ outputMode: "lint", sources: ["src/"] })).toEqual([])
    expect(validateReactCompilerConfig({ sources: (f: string) => f.includes("src") })).toEqual([])
    expect(validateReactCompilerConfig("yes")).toHaveLength(1)
    expect(validateReactCompilerConfig({ compilationMode: "nope" })[0]).toContain(
      '"reactCompiler.compilationMode" must be one of "infer"',
    )
    expect(validateReactCompilerConfig({ target: "16" })).toHaveLength(1)
    expect(validateReactCompilerConfig({ sources: "src" })).toHaveLength(1)
    expect(validateReactCompilerConfig({ gating: { source: "flags" } })).toHaveLength(1)
  })

  it("panics on invalid options in gatsby-config and warns about unknown keys", () => {
    expect(() => normalizeConfig({ reactCompiler: { outputMode: "server" } })).toThrow(
      /Invalid "reactCompiler" option/,
    )
    const warn = vi.spyOn(reporter, "warn")
    normalizeConfig({ reactCompiler: { logger: {} } })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Unknown key "logger"'))
  })

  it("fills the target and keeps only React Compiler's options", () => {
    const r = resolveReactCompilerOptions(
      { compilationMode: "annotation", sources: ["src/"], foo: 1 } as any,
      { stage: "develop", target: "18", source: "gatsby-config" },
    )
    expect(r.options).toEqual({ compilationMode: "annotation", target: "18", sources: ["src/"] })
    expect(r.outputMode).toBe("client")
    expect(r.reportDiagnostics).toBe(false)
    expect(resolved({ outputMode: "lint" }).reportDiagnostics).toBe(true)
    expect(resolved({ target: "17" }).options.target).toBe("17")
  })
})

describe("babel-plugin-react-compiler", () => {
  it("maps its options; noEmit becomes lint mode, functions are ignored", () => {
    const { config, ignored } = fromBabelPluginOptions({
      target: 18,
      noEmit: true,
      panicThreshold: "critical_errors",
      logger: { logEvent() {} },
      environment: { validateRefAccessDuringRender: false, moduleTypeProvider: () => null },
    })
    expect(config).toEqual({
      target: "18",
      outputMode: "lint",
      panicThreshold: "critical_errors",
      environment: { validateRefAccessDuringRender: false },
    })
    expect(ignored).toEqual(["logger", "environment.moduleTypeProvider"])
  })

  it("finds setBabelPlugin registrations like those of styled-components", () => {
    const name = "/x/node_modules/babel-plugin-react-compiler/dist/index.js"
    store.dispatch({
      type: "SET_BABEL_PLUGIN",
      payload: { name, stage: "build-javascript", options: { compilationMode: "annotation" } },
    } as any)
    expect(findReactCompilerBabelRegistration("build-javascript")).toEqual({
      compilationMode: "annotation",
    })
    // another stage's registration applies
    expect(findReactCompilerBabelRegistration("build-html")).toEqual({
      compilationMode: "annotation",
    })
    freshState()
    expect(findReactCompilerBabelRegistration("develop")).toBeNull()
  })

  it("reads the site's .babelrc (also the short plugin name)", async () => {
    const dir = tmpSite({
      ".babelrc": JSON.stringify({
        presets: ["babel-preset-gatsby"],
        plugins: [["react-compiler", { target: "19", compilationMode: "infer" }]],
      }),
    })
    expect(await findReactCompilerInBabelConfig(dir, "develop")).toEqual({
      file: path.join(dir, ".babelrc"),
      options: { target: "19", compilationMode: "infer" },
    })
    const none = tmpSite({ ".babelrc": JSON.stringify({ presets: ["babel-preset-gatsby"] }) })
    expect(await findReactCompilerInBabelConfig(none, "develop")).toBeNull()
    expect(await findReactCompilerInBabelConfig(tmpSite(), "develop")).toBeNull()
  })

  it("reads function configs of babel.config.js and their env plugins", async () => {
    const dir = tmpSite({
      "package.json": JSON.stringify({ type: "commonjs" }),
      "babel.config.js": `module.exports = (api) => {
  api.cache(true)
  return {
    presets: ["babel-preset-gatsby"],
    env: { production: { plugins: ["babel-plugin-react-compiler"] } },
  }
}
`,
    })
    expect(await findReactCompilerInBabelConfig(dir, "develop")).toBeNull()
    expect(await findReactCompilerInBabelConfig(dir, "build-javascript")).toEqual({
      file: path.join(dir, "babel.config.js"),
      options: {},
    })
  })

  it("is used when gatsby-config has no reactCompiler option; false turns it off", async () => {
    const babelrc = JSON.stringify({ plugins: [["babel-plugin-react-compiler", { logger: {} }]] })
    const dir = tmpSite({ ".babelrc": babelrc })
    setSite(dir)
    const warn = vi.spyOn(reporter, "warn")
    const r = await resolveReactCompiler("build-javascript", "react")
    expect(r?.source).toBe(".babelrc")
    expect(r?.outputMode).toBe("client")
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"logger" (.babelrc)'))

    setSite(dir, { reactCompiler: false })
    expect(await resolveReactCompiler("build-javascript", "react")).toBeNull()
    setSite(tmpSite())
    expect(await resolveReactCompiler("build-javascript", "react")).toBeNull()
  })
})

describe("target", () => {
  it("follows the installed React, 19 with another renderer", () => {
    const dir = tmpSite({
      "node_modules/react/package.json": JSON.stringify({ name: "react", version: "18.3.1" }),
    })
    expect(detectReactCompilerTarget(dir, "react")).toBe("18")
    expect(detectReactCompilerTarget(dir, "redact")).toBe("19")
    expect(detectReactCompilerTarget(tmpSite(), "react")).toBe("19")
  })

  it("panics for React 18 without react-compiler-runtime", async () => {
    const dir = tmpSite({
      "node_modules/react/package.json": JSON.stringify({ name: "react", version: "18.3.1" }),
    })
    setSite(dir, { reactCompiler: true })
    await expect(resolveReactCompiler("develop", "react")).rejects.toThrow(/react-compiler-runtime/)
    // lint mode emits no runtime imports
    setSite(dir, { reactCompiler: { outputMode: "lint" } })
    expect(await resolveReactCompiler("develop", "react")).not.toBeNull()
  })
})

describe("transform", () => {
  it("memoizes components and leaves JSX for the JSX transform", async () => {
    const t = await createReactCompilerTransform(resolved(), process.cwd())
    const out = t(COMPONENT, "/site/src/counter.tsx", false)!
    expect(out.code).toContain('from "react/compiler-runtime"')
    expect(out.code).toContain("<ul onClick={t2}>{items}</ul>")
    expect(out.code).not.toContain(": string") // TypeScript removed
    expect(out.map).toBeTruthy()
    // nothing to compile: the original code stays (Vite compiles its TypeScript)
    expect(t("export const a: number = 1\n", "/site/src/a.ts", false)).toBeNull()
    expect(t("export declare const a: number\n", "/site/src/a.d.ts", false)).toBeNull()
  })

  it("compiles JSX in .js files", async () => {
    const t = await createReactCompilerTransform(resolved(), process.cwd())
    const js = COMPONENT.replace(": { label: string }", "")
    expect(t(js, "/site/src/pages/index.js", false)!.code).toContain("compiler-runtime")
  })

  it("uses the SSR output for server modules with outputMode ssr", async () => {
    const t = await createReactCompilerTransform(resolved({ outputMode: "ssr" }), process.cwd())
    const server = t(COMPONENT, "/site/src/counter.tsx", true)!
    expect(server.code).not.toContain("compiler-runtime")
    expect(server.code).not.toContain("onClick")
    expect(t(COMPONENT, "/site/src/counter.tsx", false)!.code).toContain("compiler-runtime")
  })

  it("reports diagnostics once per change; lint mode leaves the code alone", async () => {
    const warn = vi.spyOn(reporter, "warn")
    const t = await createReactCompilerTransform(resolved({ outputMode: "lint" }), "/site")
    expect(t(BAD_REF, "/site/src/bad.jsx", false)).toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]![0]).toContain("React Compiler: 1 diagnostic in src/bad.jsx")
    expect(warn.mock.calls[0]![0]).toContain("Cannot access refs during render")
    // the server build of the same file: nothing new
    t(BAD_REF, "/site/src/bad.jsx", true)
    expect(warn).toHaveBeenCalledTimes(1)
    // fixed, then broken again: reported again
    t("export const Ok = () => <p />\n", "/site/src/bad.jsx", false)
    t(BAD_REF, "/site/src/bad.jsx", false)
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it("throws for errors above panicThreshold, leaves syntax errors to Vite", async () => {
    const t = await createReactCompilerTransform(
      resolved({ panicThreshold: "all_errors" }),
      process.cwd(),
    )
    expect(() => t(BAD_REF, "/site/src/bad.jsx", false)).toThrow(/React Compiler failed/)
    expect(t("export const A = () => <b>{", "/site/src/broken.jsx", false)).toBeNull()
  })

  it("only compiles what a sources function accepts", async () => {
    const t = await createReactCompilerTransform(
      resolved({ sources: (file) => file.includes("/components/") }),
      process.cwd(),
    )
    expect(t(COMPONENT, "/site/src/pages/a.tsx", false)).toBeNull()
    expect(t(COMPONENT, "/site/src/components/a.tsx", false)).not.toBeNull()
  })

  it("leaves node_modules alone by default; a sources function can include themes", async () => {
    const theme = "/site/node_modules/gatsby-theme-blog/src/components/a.tsx"
    const byDefault = await createReactCompilerTransform(resolved(), process.cwd())
    expect(byDefault(COMPONENT, theme, false)).toBeNull()
    const withThemes = await createReactCompilerTransform(
      resolved({ sources: (file) => file.includes("/gatsby-theme-") }),
      process.cwd(),
    )
    expect(withThemes(COMPONENT, theme, false)!.code).toContain("compiler-runtime")
  })
})

describe("little-gatsby Vite plugin", () => {
  async function run(id: string, code: string, consumer = "client") {
    setSite("/site")
    const reactCompiler = await createReactCompilerTransform(resolved(), "/site")
    const plugin: any = littleGatsbyVitePlugin({
      command: "build",
      buildHash: "x",
      devSSR: true,
      getStaticQueryResult: () => null,
      reactCompiler,
      precompiledDirs: [/^\/repo\/little-gatsby\/dist\//],
    })
    const context = {
      environment: { config: { consumer } },
      error(e: Error) {
        throw e
      },
    }
    return plugin.transform.handler.call(context, code, id)
  }

  it("compiles the site's sources before their JSX (also in .js files)", async () => {
    const js = COMPONENT.replace(": { label: string }", "")
    const out = await run("/site/src/pages/index.js", js)
    expect(out.code).toContain("compiler-runtime")
    expect(out.code).toMatch(/jsx\(/) // .js: JSX compiled after React Compiler
    const tsx = await run("/site/src/components/counter.tsx", COMPONENT)
    expect(tsx.code).toContain("compiler-runtime")
  })

  it("skips dependencies, pre-bundled deps and pre-compiled runtimes", async () => {
    const js = COMPONENT.replace(": { label: string }", "")
    expect(await run("/site/node_modules/lib/index.jsx", js)).toBeNull()
    expect(await run("/site/.cache/vite/deps/lib.jsx", js)).toBeNull()
    expect(await run("/repo/little-gatsby/dist/runtime/page.jsx", js)).toBeNull()
  })
})
