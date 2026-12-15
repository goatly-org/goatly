import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { afterAll, describe, expect, it } from "vitest"
import {
  bin,
  chromium,
  freePort,
  newPage,
  removeSite,
  startDevelop,
  stopProcess,
  waitForOutput,
} from "./e2e-helpers"

/**
 * React Compiler (Oxc's port, `oxc-transform-react`) on sites: enabled in gatsby-config, through
 * babel-plugin-react-compiler in .babelrc (React 18, with react-compiler-runtime), in lint mode,
 * and in develop with Fast Refresh.
 */

const pkgDir = path.resolve(import.meta.dirname, "..")
const react18Modules = path.join(import.meta.dirname, "fixtures/react18/node_modules")

const PAGE = `import { useRef, useState } from "react"
function Counter({ label }) {
  const [n, setN] = useState(0)
  const items = [label, n].map((x) => <li key={String(x)}>{x}</li>)
  return <ul id="counter" onClick={() => setN(n + 1)}>{items}</ul>
}
function Static() {
  return <p id="static">static</p>
}
function UsesRef() {
  const r = useRef(0)
  r.current = 1
  return <p>ref</p>
}
export default function Index() {
  return <main><h1>Hello compiler</h1><Counter label="clicks" /><Static /><UsesRef /></main>
}
`

const sites: string[] = []
function makeSite(options: {
  config?: string
  files?: Record<string, string>
  react18?: boolean
}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-react-compiler-e2e-"))
  sites.push(dir)
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ name: "react-compiler-site", private: true, type: "module" }),
    "gatsby-config.mjs": `export default { siteMetadata: { title: "RC" }${options.config ? `, ${options.config}` : ""} }\n`,
    "src/pages/index.js": PAGE,
    ...options.files,
  }
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  const modules = path.join(dir, "node_modules")
  fs.mkdirSync(modules)
  fs.symlinkSync(pkgDir, path.join(modules, "gatsby"), "dir")
  const from = (name: string) =>
    options.react18 && name !== "oxc-transform-react"
      ? path.join(react18Modules, name)
      : path.join(pkgDir, "node_modules", name)
  const names = ["react", "react-dom", "oxc-transform-react"]
  if (options.react18) names.push("react-compiler-runtime")
  for (const name of names)
    fs.symlinkSync(fs.realpathSync(from(name)), path.join(modules, name), "dir")
  return dir
}

/** builds the site; stdout and stderr (warnings) of the build, which throws when it fails */
function build(dir: string): string {
  const r = spawnSync(process.execPath, [bin, "build"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, CI: "1" },
  })
  const output = `${r.stdout}${r.stderr}`
  if (r.status !== 0) throw Object.assign(new Error(`build failed:\n${output}`), { output })
  return output
}

/** the browser chunk with the page component */
function pageChunk(dir: string): string {
  const assets = path.join(dir, "public/assets")
  for (const file of fs.readdirSync(assets)) {
    if (!file.endsWith(".js")) continue
    const code = fs.readFileSync(path.join(assets, file), "utf8")
    if (code.includes("Hello compiler")) return code
  }
  throw new Error("no chunk with the page")
}

/** the server bundle: its entry and chunks */
function serverBundle(dir: string): string {
  const ssr = path.join(dir, ".cache/page-ssr")
  return fs
    .readdirSync(ssr, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".mjs"))
    .map((file) => fs.readFileSync(path.join(ssr, file), "utf8"))
    .join("\n")
}

const MEMO_SENTINEL = "react.memo_cache_sentinel"

async function serveAndClick(dir: string) {
  if (!chromium) return
  const port = await freePort()
  const server = spawn(process.execPath, [bin, "serve", "-p", String(port)], {
    cwd: dir,
    stdio: "pipe",
  })
  try {
    await waitForOutput(server, "You can now view", "serve")
    const browser = await chromium.launch()
    try {
      const { page, errors } = await newPage(browser)
      await page.goto(`http://localhost:${port}/`)
      await expect
        .poll(async () => {
          await page.click("#counter")
          return page.textContent("#counter")
        })
        .toMatch(/^clicks[1-9]/)
      expect(errors).toEqual([])
    } finally {
      await browser.close()
    }
  } finally {
    await stopProcess(server)
  }
}

afterAll(() => {
  for (const dir of sites) removeSite(dir)
})

describe("e2e: React Compiler (Oxc)", () => {
  it("compiles the site's components with reactCompiler: true (React 19)", async () => {
    const dir = makeSite({ config: "reactCompiler: true" })
    const out = build(dir)
    expect(out).toContain(
      "React Compiler (Oxc, experimental) is on (gatsby-config): target React 19",
    )
    expect(pageChunk(dir)).toContain(MEMO_SENTINEL)
    // (the server bundle has the compiled page too)
    expect(serverBundle(dir)).toContain(MEMO_SENTINEL)
    const html = fs.readFileSync(path.join(dir, "public/index.html"), "utf8")
    expect(html).toContain('<ul id="counter"><li>clicks</li><li>0</li></ul>')
    expect(html).toContain('<p id="static">static</p>')
    await serveAndClick(dir)
  })

  it("compiles with a source map for a build that writes source maps", () => {
    // (a .tsx file: only with React Compiler's source map of it does the chunk's map lead to its
    // source, and not to the compiled code)
    const about = `import { useState } from "react"
export default function About({ label = "about" }: { label?: string }) {
  const [n, setN] = useState(0)
  return <button onClick={() => setN(n + 1)}>{label} {n}</button>
}
`
    const dir = makeSite({
      config: "reactCompiler: true, vite: { build: { sourcemap: true } }",
      files: { "src/pages/about.tsx": about },
    })
    build(dir)
    expect(pageChunk(dir)).toContain(MEMO_SENTINEL)
    expect(serverBundle(dir)).toContain(MEMO_SENTINEL)
    const assets = path.join(dir, "public/assets")
    const maps = fs
      .readdirSync(assets)
      .filter((file) => file.endsWith(".js.map"))
      .map((file) => JSON.parse(fs.readFileSync(path.join(assets, file), "utf8")))
    const isAbout = (source: string) => source.endsWith("src/pages/about.tsx")
    const map = maps.find((m) => m.sources.some(isAbout))
    expect(map).toBeDefined()
    expect(map.sourcesContent[map.sources.findIndex(isAbout)]).toBe(about)
  })

  it("uses babel-plugin-react-compiler of .babelrc, with react-compiler-runtime on React 18", async () => {
    const dir = makeSite({
      react18: true,
      files: {
        ".babelrc": JSON.stringify({
          presets: ["babel-preset-gatsby"],
          plugins: [["babel-plugin-react-compiler", { target: "18" }]],
        }),
      },
    })
    const out = build(dir)
    expect(out).toContain("is on (.babelrc): target React 18")
    const chunk = pageChunk(dir)
    expect(chunk).toContain(MEMO_SENTINEL)
    expect(fs.readFileSync(path.join(dir, "public/index.html"), "utf8")).toContain(
      '<p id="static">static</p>',
    )
    await serveAndClick(dir)
  })

  it("lint mode prints diagnostics and leaves the code unchanged", () => {
    const dir = makeSite({ config: 'reactCompiler: { outputMode: "lint" }' })
    const out = build(dir)
    expect(out).toContain("lint only (the code is left unchanged)")
    expect(out).toContain("React Compiler: 1 diagnostic in src/pages/index.js")
    expect(out).toContain("Cannot access refs during render")
    // reported once, though the page is in the browser and the SSR bundle
    expect(out.split("Cannot access refs during render").length).toBe(2)
    expect(pageChunk(dir)).not.toContain(MEMO_SENTINEL)
  })

  it("fails the build for errors above panicThreshold", () => {
    const dir = makeSite({ config: 'reactCompiler: { panicThreshold: "all_errors" }' })
    let output = ""
    try {
      build(dir)
    } catch (e: any) {
      output = e.output
    }
    expect(output).toContain("React Compiler failed on")
    expect(output).toContain("Cannot access refs during render")
  })

  describe.skipIf(!chromium)("develop", () => {
    let child: ChildProcess | undefined
    afterAll(() => stopProcess(child))

    it("keeps state and shows edits with Fast Refresh", async () => {
      const dir = makeSite({ config: "reactCompiler: true" })
      const port = await freePort()
      child = await startDevelop(dir, { port })
      const browser = await chromium.launch()
      try {
        const { page, errors } = await newPage(browser)
        await page.goto(`http://localhost:${port}/`)
        await page.waitForSelector("#counter")
        const source = await (await fetch(`http://localhost:${port}/src/pages/index.js`)).text()
        expect(source).toContain(MEMO_SENTINEL)
        await expect
          .poll(async () => {
            await page.click("#counter")
            return page.textContent("#counter")
          })
          .toMatch(/^clicks[1-9]/)
        const clicked = await page.textContent("#counter")
        // a change of memoized JSX (the item, the static paragraph) shows; the state stays
        const file = path.join(dir, "src/pages/index.js")
        fs.writeFileSync(
          file,
          PAGE.replace("<li key={String(x)}>{x}</li>", "<li key={String(x)}>[{x}]</li>").replace(
            ">static<",
            ">edited<",
          ),
        )
        await expect.poll(() => page.textContent("#static")).toBe("edited")
        expect(await page.textContent("#counter")).toBe(
          clicked!.replace(/^clicks(\d+)$/, "[clicks][$1]"),
        )
        expect(errors).toEqual([])
      } finally {
        await browser.close()
      }
    })
  })
})
