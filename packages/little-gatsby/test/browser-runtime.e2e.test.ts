import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { chromium, newPage, stopProcess, waitForOutput } from "./e2e-helpers"

/**
 * The browser bundle of a build leaves out the runtime code the site does not use (build flags,
 * see node/vite/build-flags.ts). A site without any gatsby-browser API, client-only route, browser
 * redirect or section 404 page (like the benchmark sites) gets the smallest runtime: it must still
 * hydrate, navigate and show its 404 page. A gatsby-browser file whose exports static analysis
 * cannot see (`export *`) keeps every API.
 */

const pkgDir = path.resolve(import.meta.dirname, "..")
const bin = path.join(pkgDir, "bin/little-gatsby.js")

const pages: Record<string, string> = {
  "package.json": JSON.stringify({ name: "browser-runtime-site", private: true, type: "module" }),
  "gatsby-config.mjs": "export default { siteMetadata: { title: 'Runtime' } }\n",
  "src/pages/index.tsx": `import { useEffect, useState } from "react"
import { Link } from "gatsby"
export default function Index() {
  const [count, setCount] = useState(0)
  useEffect(() => { document.body.dataset.hydrated = "true" }, [])
  return (
    <main>
      <h1>Home</h1>
      <button id="count" onClick={() => setCount(count + 1)}>{count}</button>
      <Link id="to-second" to="/second/">Second</Link>
    </main>
  )
}
export const Head = () => <title>Home</title>
`,
  "src/pages/second.tsx": `export default function Second() { return <h1>Second</h1> }
export const Head = () => <title>Second</title>
`,
  "src/pages/404.tsx": `export default function NotFound() { return <h1>Not found</h1> }
export const Head = () => <title>Not found</title>
`,
}

/** a gatsby-browser file whose exports are unknown to static analysis */
const unknownExports: Record<string, string> = {
  "gatsby-browser.js": `export * from "./src/browser-apis.js"\n`,
  "src/browser-apis.js": `export const onClientEntry = () => { window.__clientEntry = true }
export const onRouteUpdate = ({ location }) => { (window.__routes ??= []).push(location.pathname) }
`,
}

function createSite(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-browser-runtime-"))
  fs.symlinkSync(
    fs.realpathSync(path.join(import.meta.dirname, "fixtures/kitchen-sink/node_modules")),
    path.join(dir, "node_modules"),
    "dir",
  )
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  execFileSync(process.execPath, [bin, "build"], {
    cwd: dir,
    stdio: "pipe",
    env: { ...process.env, LITTLE_GATSBY_SILENT: "1" },
  })
  return dir
}

/** the JavaScript of the build's browser bundle */
function browserJs(dir: string): string {
  const assets = path.join(dir, "public/assets")
  return fs
    .readdirSync(assets)
    .filter((f) => f.endsWith(".js"))
    .map((f) => fs.readFileSync(path.join(assets, f), "utf8"))
    .join("\n")
}

async function serve(dir: string, port: number): Promise<ChildProcess> {
  const server = spawn(process.execPath, [bin, "serve", "-p", String(port), "-H", "127.0.0.1"], {
    cwd: dir,
    stdio: "pipe",
  })
  await waitForOutput(server, "You can now view", "serve")
  return server
}

/** console errors apart from the 404 responses the browser reports */
const without404 = (errors: string[]) => errors.filter((e) => !e.includes("status of 404"))

describe("e2e: browser runtime of a build", () => {
  describe("a site that uses no optional part of the runtime", () => {
    const PORT = 9381
    const base = `http://127.0.0.1:${PORT}`
    let dir: string
    let server: ChildProcess | undefined

    beforeAll(async () => {
      dir = createSite(pages)
      server = await serve(dir, PORT)
    })
    afterAll(async () => {
      await stopProcess(server)
      if (dir) fs.rmSync(dir, { recursive: true, force: true })
    })

    it("leaves the API runner and the Head sync of React 18 out", () => {
      const js = browserJs(dir)
      for (const left of [
        // the call sites of the gatsby-browser APIs
        "onClientEntry",
        "onRouteUpdate",
        "wrapRootElement",
        "serviceWorker",
        // the Head sync of React 18 (react-dom 19 hoists head elements itself)
        "MutationObserver",
      ])
        expect(js.includes(left), left).toBe(false)
    })

    it.skipIf(!chromium)("hydrates, navigates and shows the 404 page", async () => {
      const browser = await chromium.launch()
      try {
        const { page, errors } = await newPage(browser, { warnings: true })
        await page.goto(`${base}/`)
        await page.waitForFunction(() => document.body.dataset.hydrated === "true")
        await page.click("#count")
        await expect.poll(() => page.textContent("#count")).toBe("1")
        expect(await page.title()).toBe("Home")

        await page.evaluate(() => ((window as any).__noReload = true))
        await page.click("#to-second")
        await expect.poll(() => page.textContent("h1")).toBe("Second")
        await expect.poll(() => page.title()).toBe("Second")
        expect(await page.evaluate(() => location.pathname)).toBe("/second/")
        await page.goBack()
        await expect.poll(() => page.textContent("h1")).toBe("Home")
        await expect.poll(() => page.title()).toBe("Home")
        await page.evaluate(() => (window as any).___navigate("/missing/"))
        await expect.poll(() => page.textContent("h1")).toBe("Not found")
        expect(await page.evaluate(() => location.pathname)).toBe("/missing/")
        expect(await page.evaluate(() => (window as any).__noReload)).toBe(true)

        const response = await page.goto(`${base}/also-missing/`)
        expect(response.status()).toBe(404)
        await expect.poll(() => page.textContent("h1")).toBe("Not found")
        expect(await page.title()).toBe("Not found")
        expect(await page.locator("title").count()).toBe(1)
        expect(without404(errors)).toEqual([])
        await page.close()
      } finally {
        await browser.close()
      }
    })
  })

  describe("a gatsby-browser file with exports static analysis cannot see", () => {
    const PORT = 9382
    let dir: string
    let server: ChildProcess | undefined

    beforeAll(async () => {
      dir = createSite({ ...pages, ...unknownExports })
      server = await serve(dir, PORT)
    })
    afterAll(async () => {
      await stopProcess(server)
      if (dir) fs.rmSync(dir, { recursive: true, force: true })
    })

    it("keeps the code of every browser API", () => {
      const js = browserJs(dir)
      for (const api of ["onClientEntry", "onRouteUpdate", "onPreRouteUpdate", "wrapRootElement"])
        expect(new RegExp(`[\`"']${api}[\`"']`).test(js), api).toBe(true)
    })

    it.skipIf(!chromium)("runs the APIs it exports", async () => {
      const browser = await chromium.launch()
      try {
        const { page, errors } = await newPage(browser, { warnings: true })
        await page.goto(`http://127.0.0.1:${PORT}/`)
        await page.waitForFunction(() => document.body.dataset.hydrated === "true")
        expect(await page.evaluate(() => (window as any).__clientEntry)).toBe(true)
        await page.click("#to-second")
        await expect.poll(() => page.textContent("h1")).toBe("Second")
        await expect.poll(() => page.evaluate(() => (window as any).__routes)).toEqual(["/second/"])
        expect(without404(errors)).toEqual([])
        await page.close()
      } finally {
        await browser.close()
      }
    })
  })
})
