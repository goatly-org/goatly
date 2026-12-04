import crypto from "node:crypto"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  bundleInput,
  childExecArgv,
  serializeError,
  startBundleProcess,
} from "../src/node/build/bundle-process"
import { markPreprocessed } from "../src/node/query/compile"
import { resetStore, store } from "../src/node/redux"
import { overlayPlainData, overlayPlainDataInto, plainData } from "../src/node/utils/plain-data"

describe("plainData", () => {
  it("copies plain data and leaves code out", () => {
    class Thing {
      kind = "thing"
    }
    const fn = () => 1
    const { value, lossy } = plainData({
      n: 1,
      s: "a",
      b: false,
      nil: null,
      date: new Date(0),
      re: /x/g,
      list: [1, fn, { deep: true }],
      fn,
      thing: new Thing(),
      map: new Map(),
    })
    expect(lossy).toBe(true)
    expect(value).toEqual({
      n: 1,
      s: "a",
      b: false,
      nil: null,
      date: new Date(0),
      re: /x/g,
      // (an array keeps its indexes)
      list: [1, undefined, { deep: true }],
    })
    expect(plainData({ a: [1, { b: "c" }] })).toEqual({
      value: { a: [1, { b: "c" }] },
      lossy: false,
    })
  })

  it("leaves cycles out", () => {
    const a: Record<string, unknown> = { x: 1 }
    a.self = a
    expect(plainData(a)).toEqual({ value: { x: 1 }, lossy: true })
    // (the same object twice, not a cycle, is copied twice)
    const shared = { y: 2 }
    expect(plainData({ one: shared, two: shared })).toEqual({
      value: { one: { y: 2 }, two: { y: 2 } },
      lossy: false,
    })
  })
})

describe("overlayPlainData", () => {
  it("puts the sent values over the own ones, and keeps the own code", () => {
    const resolve = () => "own"
    class Instance {
      kind = "instance"
    }
    const instance = new Instance()
    const own = {
      greeting: "hello",
      resolve,
      plugins: [{ resolve: "a", module: instance, pluginOptions: { x: 1 } }],
      nested: { keep: true, change: 1 },
    }
    const sent = plainData({
      ...own,
      digest: "computed in bootstrap",
      plugins: [{ resolve: "a", module: instance, pluginOptions: { x: 2 } }],
      nested: { keep: true, change: 2 },
    }).value
    const merged = overlayPlainData(own, sent) as any
    expect(merged.resolve).toBe(resolve)
    expect(merged.greeting).toBe("hello")
    expect(merged.digest).toBe("computed in bootstrap")
    expect(merged.plugins[0].module).toBe(instance)
    expect(merged.plugins[0].pluginOptions).toEqual({ x: 2 })
    expect(merged.nested).toEqual({ keep: true, change: 2 })
    // (the own options are not changed)
    expect(own.nested.change).toBe(1)
  })

  it("takes a sent value that replaced own code, and keeps own code the sender couldn't send", () => {
    expect(overlayPlainData(() => 1, "now a string")).toBe("now a string")
    const fn = () => 1
    expect(overlayPlainData({ a: fn }, {})).toEqual({ a: fn })
    expect(overlayPlainData([fn, 1], [undefined, 2])).toEqual([fn, 2])
  })
})

describe("overlayPlainDataInto", () => {
  it("changes the own objects in place: code that holds them sees the sent values", () => {
    const fn = () => 1
    const nested = { change: 1, fn }
    const list = [{ a: 1 }, fn, 3]
    const options = { nested, list, keep: "own" }
    overlayPlainDataInto(options, {
      nested: { change: 2 },
      list: [{ a: 2 }, undefined],
      digest: "computed in bootstrap",
    })
    expect(options.nested).toBe(nested)
    expect(nested).toEqual({ change: 2, fn })
    expect(options.list).toBe(list)
    // (the sender's array is shorter: it removed an element)
    expect(list).toEqual([{ a: 2 }, fn])
    expect(options).toMatchObject({ keep: "own", digest: "computed in bootstrap" })
  })
})

describe("bundleInput", () => {
  afterEach(() => resetStore())
  const webpackCompat = { alias: {}, define: {} }
  const hooks = {
    "build-javascript": { webpackCompat },
    "build-html": { webpackCompat: { alias: { a: "/b" }, define: {} } },
  }

  it("sends the pages without their context, the components without their pages", () => {
    const state = store.getState()
    state.pages.set("/a/", {
      path: "/a/",
      component: "/site/src/a.js",
      componentChunkName: "component---src-a-js",
      context: { big: "x".repeat(1000) },
    } as any)
    state.components.set("/site/src/a.js", {
      componentPath: "/site/src/a.js",
      componentChunkName: "component---src-a-js",
      query: "",
      pages: new Set(["/a/"]),
      isInBootstrap: true,
    })
    const input = bundleInput(hooks, new Map([["123", { site: { title: "t" } }]]))
    expect(input.pages).toEqual([
      { path: "/a/", component: "/site/src/a.js", componentChunkName: "component---src-a-js" },
    ])
    expect(input.components[0]).not.toHaveProperty("pages")
    expect(input.staticQueryResults).toEqual([["123", { site: { title: "t" } }]])
    expect(input.hooks["build-html"].webpackCompat.alias).toEqual({ a: "/b" })
  })

  it("sends the files preprocessSource ran for: the child doesn't run them again", () => {
    const digest = crypto.createHash("sha1").update("contents").digest("hex")
    markPreprocessed([["/site/src/a.js", digest]])
    expect(bundleInput(hooks, new Map()).preprocessed).toContainEqual(["/site/src/a.js", digest])
  })

  it("sends the Babel settings, unless they hold code", () => {
    const state = store.getState()
    state.babelrc.stages.develop = {
      plugins: [{ name: "p", options: { a: 1 } }],
      presets: [],
      options: {},
    }
    expect(bundleInput(hooks, new Map()).babel).toEqual({
      develop: { plugins: [{ name: "p", options: { a: 1 } }], presets: [], options: {} },
    })
    state.babelrc.stages.develop.plugins.push({ name: "q", options: { test: () => true } })
    expect(bundleInput(hooks, new Map()).babel).toBeUndefined()
  })

  it("sends the null-loader rules, unless they hold code (the child runs the hooks again for them)", () => {
    const rules = [{ test: /browser-only/, exclude: ["/site/src/keep"] }]
    const withRules = (nullRules: unknown[]) => ({
      "build-javascript": { webpackCompat: { alias: {}, define: {}, nullRules: [] } },
      "build-html": { webpackCompat: { alias: { a: "/b" }, define: {}, nullRules } },
    })
    const sent = bundleInput(withRules(rules) as any, new Map()).hooks
    expect(sent["build-html"].webpackCompat.nullRules).toEqual(rules)
    expect(sent["build-javascript"].webpackCompat.nullRules).toEqual([])
    const withCode = bundleInput(
      withRules([...rules, { test: (p: string) => p.endsWith(".js") }]) as any,
      new Map(),
    ).hooks
    expect(withCode["build-html"].webpackCompat).toEqual({ alias: { a: "/b" }, define: {} })
    expect(withCode["build-javascript"].webpackCompat.nullRules).toEqual([])
  })
})

describe("serializeError", () => {
  it("keeps the message, the stack and the plain data of a bundler's error", () => {
    const e = Object.assign(new Error("Could not resolve"), {
      id: "/site/src/a.js",
      loc: { line: 1, column: 2 },
      plugin: "vite:resolve",
      hook: () => {},
    })
    const s = serializeError(e)
    expect(s.message).toBe("Could not resolve")
    expect(s.stack).toContain("Could not resolve")
    expect(s.props).toEqual({
      id: "/site/src/a.js",
      loc: { line: 1, column: 2 },
      plugin: "vite:resolve",
    })
    expect(serializeError("plain")).toEqual({ name: "Error", message: "plain" })
  })
})

describe("childExecArgv", () => {
  it("leaves out the flags that pick what runs: the child would run them, not bundle-child.js", () => {
    const code = "import('goatly/node').then((m) => m.build({ directory: '.' }))"
    expect(childExecArgv(["-e", code])).toEqual([])
    expect(childExecArgv(["--input-type=module", "-e", code])).toEqual([])
    expect(childExecArgv(["--input-type", "module", "--eval", code])).toEqual([])
    expect(childExecArgv([`--eval=${code}`])).toEqual([])
    expect(childExecArgv(["-p", code])).toEqual([])
    expect(childExecArgv(["-pe", code])).toEqual([])
    expect(childExecArgv(["--print", code])).toEqual([])
    expect(childExecArgv(["-i"])).toEqual([])
    expect(childExecArgv(["--test", "--test-reporter=dot"])).toEqual(["--test-reporter=dot"])
    expect(childExecArgv(["--watch", "--watch-path", "src", "--watch-path=lib"])).toEqual([])
    expect(childExecArgv(["--run", "build"])).toEqual([])
    // Bun's
    expect(childExecArgv(["--smol", "-e", code])).toEqual(["--smol"])
  })

  it("keeps the other flags, but not the debugger's and profiler's", () => {
    expect(
      childExecArgv([
        "--max-old-space-size=4096",
        "--import",
        "tsx",
        "--conditions=development",
        "--inspect=9229",
        "--cpu-prof",
        "-e",
        "code",
        "--enable-source-maps",
      ]),
    ).toEqual([
      "--max-old-space-size=4096",
      "--import",
      "tsx",
      "--conditions=development",
      "--enable-source-maps",
    ])
  })
})

describe("startBundleProcess", () => {
  afterEach(() => vi.unstubAllEnvs())

  it("refuses to start in a bundler's process: it would start bundlers without end", () => {
    vi.stubEnv("GOATLY_BUNDLE_CHILD", "1")
    expect(() =>
      startBundleProcess({ directory: process.cwd(), renderer: null, pluginOptions: [] }),
    ).toThrow(/without end/)
  })
})
