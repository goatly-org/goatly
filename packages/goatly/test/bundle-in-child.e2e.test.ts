import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { removeSite } from "./e2e-helpers"

/**
 * Bundling in a child process (src/node/build/bundle-process.ts): the config hooks run in the main
 * process with the state of bootstrap, onPluginInit and onCreateViteConfig in the child, which
 * takes over the main process's plugin options.
 */

const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")
const nodeApi = path.resolve(import.meta.dirname, "../dist/node/index.js")

/** a local plugin that records in which process each API ran (`calls.log`) */
const pluginNode = `import fs from "node:fs"
import path from "node:path"
const log = (api) => fs.appendFileSync(path.join(process.cwd(), "calls.log"), api + " " + process.pid + "\\n")
let fromPreInit
export const onPreInit = () => {
  log("onPreInit")
  fromPreInit = { alias: path.join(process.cwd(), "src/message.js"), value: "set in onPreInit" }
}
export const onPluginInit = (_, pluginOptions) => log("onPluginInit digest=" + pluginOptions.digest)
export const onPreBootstrap = (_, pluginOptions) => {
  // (a value bootstrap computes, like gatsby-plugin-manifest's icon digest)
  pluginOptions.digest = "digest-from-bootstrap"
}
export const onCreateWebpackConfig = ({ stage, actions, plugins }) => {
  log("onCreateWebpackConfig " + stage)
  actions.setWebpackConfig({
    resolve: { alias: { "@message": fromPreInit.alias } },
    plugins: [plugins.define({ __FROM_PRE_INIT__: JSON.stringify(fromPreInit.value) })],
  })
}
export const onCreateBabelConfig = ({ stage, actions }) => {
  log("onCreateBabelConfig " + stage)
  // (an option that is code: the bundler's process runs this hook again)
  if (process.env.BABEL_WITH_CODE) actions.setBabelPlugin({ name: "a-babel-plugin", options: { test: () => true } })
}
export const onCreateViteConfig = ({ stage, reporter }) => {
  log("onCreateViteConfig " + stage)
  if (stage === "build-javascript") reporter.warn("warning from onCreateViteConfig")
  return { define: { __FROM_VITE_HOOK__: JSON.stringify("set in onCreateViteConfig") } }
}
`

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "bundle-in-child-site", private: true, type: "module" }),
  "gatsby-config.mjs": `export default { plugins: [{ resolve: "./plugins/local-plugin", options: { greeting: "hello" } }] }\n`,
  "plugins/local-plugin/package.json": JSON.stringify({ name: "local-plugin", type: "module" }),
  "plugins/local-plugin/gatsby-node.mjs": pluginNode,
  "plugins/local-plugin/gatsby-browser.mjs": `export const onClientEntry = (_, options) => { window.__options = options }\n`,
  "src/message.js": `export default "message via the alias"\n`,
  "src/pages/index.js": `import React from "react"
import message from "@message"
export default function Home() {
  return (
    <main>
      <p id="alias">{message}</p>
      <p id="define">{__FROM_PRE_INIT__}</p>
      <p id="vite">{__FROM_VITE_HOOK__}</p>
    </main>
  )
}
`,
}

function createSite(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-bundle-in-child-"))
  fs.symlinkSync(
    fs.realpathSync(path.join(import.meta.dirname, "fixtures/kitchen-sink/node_modules")),
    path.join(dir, "node_modules"),
    "dir",
  )
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  return dir
}

/** every file of a directory, by relative path (with "/" on every platform) */
function readTree(dir: string, base = dir, out: Record<string, string> = {}) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) readTree(file, base, out)
    else out[path.relative(base, file).split(path.sep).join("/")] = fs.readFileSync(file, "latin1")
  }
  return out
}

describe("e2e: bundling in a child process", () => {
  let dir: string
  const build = (env: Record<string, string>) => {
    fs.rmSync(path.join(dir, ".cache"), { recursive: true, force: true })
    fs.rmSync(path.join(dir, "public"), { recursive: true, force: true })
    fs.rmSync(path.join(dir, "calls.log"), { force: true })
    const res = spawnSync(process.execPath, [bin, "build"], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, GOATLY_SILENT: "", BABEL_WITH_CODE: "", ...env },
    })
    const calls = fs.existsSync(path.join(dir, "calls.log"))
      ? fs
          .readFileSync(path.join(dir, "calls.log"), "utf8")
          .trim()
          .split("\n")
          .map((line) => {
            const pid = Number(line.slice(line.lastIndexOf(" ") + 1))
            return { api: line.slice(0, line.lastIndexOf(" ")), pid }
          })
      : []
    return { status: res.status, output: `${res.stdout}${res.stderr}`, calls }
  }

  beforeAll(() => {
    dir = createSite()
  })
  afterAll(() => removeSite(dir))

  it("builds the bundles and pages, the same from build to build", () => {
    const first = build({})
    expect(first.status, first.output).toBe(0)
    const expected = readTree(path.join(dir, "public"))
    const second = build({})
    expect(second.status, second.output).toBe(0)
    expect(readTree(path.join(dir, "public"))).toEqual(expected)
    const html = expected["index.html"]!
    expect(html).toContain("message via the alias")
    expect(html).toContain("set in onPreInit")
    expect(html).toContain("set in onCreateViteConfig")
    // the plugin options as bootstrap left them, in the browser bundle
    const app = Object.entries(expected).find(([f]) => /^assets\/app-.*\.js$/.test(f))![1]
    expect(app).toContain("digest-from-bootstrap")
  })

  it("runs the config hooks in the main process, onPluginInit and onCreateViteConfig in the child", () => {
    const { status, output, calls } = build({})
    expect(status, output).toBe(0)
    const main = calls.find((c) => c.api === "onPreInit")!.pid
    const where = (api: string) => calls.filter((c) => c.api === api).map((c) => c.pid)
    expect(where("onCreateWebpackConfig build-javascript")).toEqual([main])
    expect(where("onCreateWebpackConfig build-html")).toEqual([main])
    expect(where("onCreateBabelConfig build-javascript")).toEqual([main])
    const [child] = where("onCreateViteConfig build-javascript")
    expect(child).not.toBe(main)
    expect(where("onCreateViteConfig build-html")).toEqual([child])
    // (the child's sees the options as bootstrap left them in the main process: they are applied
    // before its onPluginInit)
    expect(where("onPluginInit digest=undefined")).toEqual([main])
    expect(where("onPluginInit digest=digest-from-bootstrap")).toEqual([child])
    // (the child doesn't run onPreInit: its state comes from the main process's hooks)
    expect(where("onPreInit")).toEqual([main])
    // its reporter output goes to the main process's
    expect(output).toContain("warning from onCreateViteConfig")
  })

  it("runs onCreateBabelConfig again in the child when its settings hold code", () => {
    const { status, output, calls } = build({ BABEL_WITH_CODE: "1" })
    expect(status, output).toBe(0)
    const main = calls.find((c) => c.api === "onPreInit")!.pid
    const babel = calls.filter((c) => c.api === "onCreateBabelConfig build-html").map((c) => c.pid)
    expect(babel).toHaveLength(2)
    expect(babel[0]).toBe(main)
    expect(babel[1]).not.toBe(main)
  })

  it("builds from `node -e`: the child runs bundle-child.js, not the -e code again", () => {
    fs.rmSync(path.join(dir, "public"), { recursive: true, force: true })
    fs.rmSync(path.join(dir, "calls.log"), { force: true })
    const code = `import(${JSON.stringify(pathToFileURL(nodeApi).href)}).then((m) => m.build({ directory: process.cwd() }))`
    const res = spawnSync(process.execPath, ["-e", code], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, GOATLY_SILENT: "", BABEL_WITH_CODE: "" },
      // (were the -e code run in the child, each build would start another: stop it)
      timeout: 120_000,
      killSignal: "SIGKILL",
    })
    const output = `${res.stdout}${res.stderr}`
    expect(res.signal, output).toBeNull()
    expect(res.status, output).toBe(0)
    expect(fs.readFileSync(path.join(dir, "public/index.html"), "utf8")).toContain(
      "message via the alias",
    )
    // one build: onPreInit ran in one process only
    const preInit = fs
      .readFileSync(path.join(dir, "calls.log"), "utf8")
      .split("\n")
      .filter((line) => line.startsWith("onPreInit "))
    expect(preInit).toHaveLength(1)
  })

  it("fails the build with the bundler's error", () => {
    const page = path.join(dir, "src/pages/broken.js")
    fs.writeFileSync(page, `import missing from "./does-not-exist"\nexport default () => missing\n`)
    try {
      const { status, output } = build({})
      expect(status).not.toBe(0)
      expect(output).toContain("does-not-exist")
    } finally {
      fs.rmSync(page)
    }
  })
})
