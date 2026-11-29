import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { chromium, coreDir, newPage, pkgDir, stopProcess, waitForOutput } from "./e2e-helpers"

/**
 * A site with little-gatsby (as `gatsby`) and little-gatsby-redact installed in node_modules, as
 * sites get them from npm (like little-gatsby's develop-installed.e2e). The fixture links both from
 * the workspace instead (their real paths are outside node_modules), and Vite treats files in
 * node_modules differently: its dependency scan does not look into packages, and imports from files
 * in node_modules are not pre-bundled on demand. Also, the renderer module that gatsby-config
 * names is imported from node_modules by Node itself.
 */

const PORT = 9351
/** a string of React's production builds (formatProdErrorMessage), not in Redact */
const REACT_PRODUCTION = "Minified React error #"
/** a string of Redact's browser runtime (the key of its shared internals) */
const REDACT = "@tanstack/redact.ReactSharedInternals"

/**
 * A site whose node_modules/gatsby and node_modules/little-gatsby-redact are copies of the built
 * packages (not links), with @tanstack/redact and no react/react-dom.
 */
function createSite(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-redact-installed-"))
  const modules = path.join(dir, "node_modules")
  const install = (from: string, name: string, entries: string[]) => {
    const to = path.join(modules, name)
    fs.mkdirSync(to, { recursive: true })
    for (const entry of entries)
      fs.cpSync(path.join(from, entry), path.join(to, entry), { recursive: true })
    // its dependencies (pnpm puts them next to the package)
    fs.symlinkSync(
      fs.realpathSync(path.join(from, "node_modules")),
      path.join(to, "node_modules"),
      "dir",
    )
  }
  install(coreDir, "gatsby", ["bin", "dist", "types", "package.json"])
  install(pkgDir, "little-gatsby-redact", ["dist", "types", "package.json"])
  fs.mkdirSync(path.join(modules, "@tanstack"))
  fs.symlinkSync(
    fs.realpathSync(path.join(pkgDir, "node_modules/@tanstack/redact")),
    path.join(modules, "@tanstack/redact"),
    "dir",
  )
  const files: Record<string, string> = {
    "package.json": JSON.stringify({
      name: "installed-redact-site",
      private: true,
      type: "module",
    }),
    "gatsby-config.mjs": `import { redact } from "little-gatsby-redact"

export default { renderer: redact() }
`,
    "src/pages/index.jsx": `import { useState } from "react"
export default function Index() {
  const [count, setCount] = useState(0)
  return <button id="counter" onClick={() => setCount(count + 1)}>clicked {count}</button>
}
`,
  }
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  return dir
}

let dir: string
let bin: string
beforeAll(() => {
  dir = createSite()
  bin = path.join(dir, "node_modules/gatsby/bin/little-gatsby.js")
})
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

describe("e2e: build with little-gatsby-redact installed in node_modules", () => {
  it("renders with Redact, without React in the browser bundle", () => {
    execFileSync(process.execPath, [bin, "build"], { cwd: dir, stdio: "pipe", encoding: "utf8" })
    const html = fs.readFileSync(path.join(dir, "public/index.html"), "utf8")
    expect(html).toContain('<button id="counter">clicked <!-- -->0</button>')
    const assets = path.join(dir, "public/assets")
    const scripts = fs
      .readdirSync(assets)
      .filter((file) => file.endsWith(".js"))
      .map((file) => ({ file, code: fs.readFileSync(path.join(assets, file), "utf8") }))
    expect(scripts.filter(({ code }) => code.includes(REACT_PRODUCTION))).toEqual([])
    expect(scripts.some(({ code }) => code.includes(REDACT))).toBe(true)
  })
})

describe.skipIf(!chromium)(
  "e2e: develop with little-gatsby-redact installed in node_modules",
  () => {
    let child: ChildProcess | undefined
    beforeAll(async () => {
      child = spawn(process.execPath, [bin, "develop", "-p", String(PORT)], {
        cwd: dir,
        stdio: "pipe",
      })
      await waitForOutput(child, "/___graphql", "dev server")
    })
    afterAll(async () => {
      await stopProcess(child)
    })

    it("hydrates the page", async () => {
      const browser = await chromium.launch()
      try {
        const { page, errors } = await newPage(browser)
        await page.goto(`http://localhost:${PORT}/`)
        // a click before hydration does nothing: click until the handler answers
        await expect
          .poll(
            async () => {
              await page.locator("#counter").click()
              return page.textContent("#counter")
            },
            { timeout: 15_000 },
          )
          .toMatch(/^clicked [1-9]/)
        expect(errors).toEqual([])
      } finally {
        await browser.close()
      }
    })
  },
)
