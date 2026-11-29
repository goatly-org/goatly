import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { chromium, newPage, stopProcess, waitForOutput } from "./e2e-helpers"

/**
 * `gatsby develop` with little-gatsby installed in node_modules, as sites get it from npm. The
 * fixtures link it from the workspace instead (its real path is outside node_modules), and Vite
 * treats files in node_modules differently: its dependency scan does not look into packages, and
 * imports from files in node_modules are not pre-bundled on demand. So a CommonJS dependency of the
 * client runtime (react-dom/client) is only pre-bundled when the scan finds it.
 */

const pkgDir = path.resolve(import.meta.dirname, "..")
const fixtureModules = path.join(import.meta.dirname, "fixtures/kitchen-sink/node_modules")
const PORT = 9341

/** A site whose node_modules/gatsby is a copy of the built package (not a link). */
function createSite(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-installed-"))
  const modules = path.join(dir, "node_modules")
  const gatsby = path.join(modules, "gatsby")
  fs.mkdirSync(gatsby, { recursive: true })
  for (const entry of ["bin", "dist", "types", "package.json"])
    fs.cpSync(path.join(pkgDir, entry), path.join(gatsby, entry), { recursive: true })
  // its dependencies (pnpm puts them next to the package)
  fs.symlinkSync(
    fs.realpathSync(path.join(pkgDir, "node_modules")),
    path.join(gatsby, "node_modules"),
    "dir",
  )
  for (const name of ["react", "react-dom"])
    fs.symlinkSync(
      fs.realpathSync(path.join(fixtureModules, name)),
      path.join(modules, name),
      "dir",
    )
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ name: "installed-site", private: true, type: "module" }),
    "gatsby-config.mjs": "export default {}\n",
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

describe.skipIf(!chromium)("e2e: develop with little-gatsby installed in node_modules", () => {
  let dir: string
  let child: ChildProcess | undefined
  beforeAll(async () => {
    dir = createSite()
    child = spawn(
      process.execPath,
      [path.join(dir, "node_modules/gatsby/bin/little-gatsby.js"), "develop", "-p", String(PORT)],
      { cwd: dir, stdio: "pipe" },
    )
    await waitForOutput(child, "/___graphql", "dev server")
  })
  afterAll(async () => {
    await stopProcess(child)
    fs.rmSync(dir, { recursive: true, force: true })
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
})
