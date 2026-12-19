import fs from "node:fs"
import path from "node:path"
import { spawnSync, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  bin,
  chromium,
  createSite,
  freePort,
  removeSite,
  startDevelop,
  stopProcess,
} from "./e2e-helpers"

/**
 * An import of a name that the module does not export. The build fails on it (Rolldown's
 * MISSING_EXPORT). develop reports the same error and the importer, in the terminal and in the
 * overlay: from server rendering, where the name was undefined, and from the browser, where the
 * modules fail to link and the page stays blank.
 */

const PORT = await freePort()

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "missing-export-site", private: true }),
  "gatsby-config.js": `module.exports = { trailingSlash: "always" }\n`,
  "node_modules/esm-lib/package.json": JSON.stringify({
    name: "esm-lib",
    type: "module",
    main: "index.js",
  }),
  "node_modules/esm-lib/index.js": `export const present = "present"\n`,
  "src/components/thing.jsx": `export const Present = () => <p>present</p>\n`,
  // the client imports it statically, on every page: a test makes it import a missing name
  "gatsby-browser.js": `import "./src/browser-entry"\n`,
  "src/browser-entry.js": `import { Present } from "./components/thing"\nwindow.__present = Present\n`,
  "src/components/browser-only.jsx": `import { present, Absent } from "esm-lib"
export default [present, Absent]
`,
  "src/pages/index.jsx": `export default function Index() {
  return <p id="index">index</p>
}
`,
  "src/pages/local.jsx": `// a page

import { Present, Missing } from "../components/thing"
export default function Local() {
  return <Missing />
}
`,
  "src/pages/dep.jsx": `import { present, Gone } from "esm-lib"
export default function Dep() {
  return <p>{present} {Gone}</p>
}
`,
  // a cycle: b.js imports y from a.js while a.js still runs, before its `export *` adds y
  "src/cycle/a.js": `import { z } from "./b.js"\nexport * from "./c.js"\nexport const usesZ = () => z\n`,
  "src/cycle/b.js": `import { y } from "./a.js"\nexport const z = 1\nexport const useY = () => y\n`,
  "src/cycle/c.js": `export const y = "y"\n`,
  "src/pages/cycle.jsx": `import { useY } from "../cycle/b.js"
export default function Cycle() {
  return <p id="cycle">{useY()}</p>
}
`,
  // a module that only the browser loads
  "src/pages/browser.jsx": `import * as React from "react"
export default function Browser() {
  React.useEffect(() => {
    import("../components/browser-only")
  }, [])
  return <p>browser</p>
}
`,
}

describe("e2e: an import of a name that the module does not export", () => {
  let dir: string
  let child: ChildProcess | undefined
  let browser: any
  let output = ""

  /** what the overlay shows, once there is one */
  async function overlayOf(page: any) {
    await page.waitForSelector("vite-error-overlay", { state: "attached" })
    return page.evaluate(() => {
      const root = document.querySelector("vite-error-overlay")!.shadowRoot!
      const text = (selector: string) => root.querySelector(selector)?.textContent?.trim() ?? ""
      return { message: text(".message-body"), file: text(".file"), frame: text(".frame") }
    })
  }

  beforeAll(() => {
    dir = createSite("missing-export-site", { files, modules: "goatly" })
  })
  afterAll(async () => {
    await browser?.close()
    await stopProcess(child)
    removeSite(dir)
  })

  it("the build fails with each import and its file", () => {
    const r = spawnSync(process.execPath, [bin, "build"], { cwd: dir, encoding: "utf8" })
    const out = r.stdout + r.stderr
    expect(r.status, out).not.toBe(0)
    expect(out).toContain('"Missing" is not exported by "src/components/thing.jsx"')
    expect(out).toContain("src/pages/local.jsx:")
    expect(out).toContain('"Gone" is not exported by "node_modules/esm-lib/index.js"')
    expect(out).toContain('"Absent" is not exported by "node_modules/esm-lib/index.js"')
  })

  describe.skipIf(!chromium)("develop", () => {
    beforeAll(async () => {
      child = await startDevelop(dir, { port: PORT, onOutput: (text) => (output += text) })
      browser = await chromium.launch()
    })

    it("reports it from server rendering", async () => {
      const page = await browser.newPage()
      await page.goto(`http://localhost:${PORT}/local/`)
      const message =
        '"Missing" is not exported by "src/components/thing.jsx", imported by "src/pages/local.jsx".'
      const overlay = await overlayOf(page)
      expect(overlay.message).toContain(
        `Server rendering of "/local/" failed in src/pages/local.jsx:3\n\nSyntaxError: ${message}`,
      )
      expect(overlay.file).toBe("src/pages/local.jsx:3:1")
      expect(overlay.frame).toMatch(/^3 +\| import \{ Present, Missing \}/m)
      expect(output).toContain(message)

      await page.goto(`http://localhost:${PORT}/dep/`)
      expect((await overlayOf(page)).message).toContain(
        'SyntaxError: "Gone" is not exported by "node_modules/esm-lib/index.js", imported by "src/pages/dep.jsx".',
      )
      await page.close()
    })

    it("is no error for a name that a module in a cycle exports later", async () => {
      const html = await (await fetch(`http://localhost:${PORT}/cycle/`)).text()
      expect(html).toMatch(/<p id="cycle">y<\/p>/)
    })

    it("reports it from the browser, as each browser words it", async () => {
      const message =
        '"Absent" is not exported by "node_modules/esm-lib/index.js", imported by "src/components/browser-only.jsx".'
      const page = await browser.newPage()
      await page.goto(`http://localhost:${PORT}/browser/`)
      // V8 names the module the import requests
      const overlay = await overlayOf(page)
      expect(overlay.message).toBe(
        `Unhandled runtime error in src/components/browser-only.jsx:1\n\nSyntaxError: ${message}`,
      )
      expect(overlay.file).toMatch(/^src\/components\/browser-only\.jsx:1:\d+$/)
      await expect.poll(() => output).toContain(message)
      await page.close()

      // SpiderMonkey and JavaScriptCore name only the name: the module that does not export it is
      // found
      for (const browserMessage of [
        "import not found: Absent",
        "Importing binding name 'Absent' is not found.",
      ]) {
        const other = await browser.newPage()
        await other.goto(`http://localhost:${PORT}/`)
        await other.waitForSelector("#index")
        // (the report of the page's error reporter, through Vite's client: a string, which the
        // test's own transform leaves as it is)
        const report = { path: "/", first: true, name: "SyntaxError", message: browserMessage }
        await other.evaluate(
          `import("/@vite/client").then(({ createHotContext }) =>
            createHotContext("/missing-export-test").send("goatly:runtime-error", ${JSON.stringify(report)}))`,
        )
        expect((await overlayOf(other)).message).toContain(`SyntaxError: ${message}`)
        await other.close()
      }
    })

    it("reports it from a module that the client imports statically", async () => {
      fs.writeFileSync(
        path.join(dir, "src/browser-entry.js"),
        `import { Present, Unknown } from "./components/thing"\nwindow.__present = [Present, Unknown]\n`,
      )
      const message =
        '"Unknown" is not exported by "src/components/thing.jsx", imported by "src/browser-entry.js".'
      const page = await browser.newPage()
      await page.goto(`http://localhost:${PORT}/`)
      const overlay = await overlayOf(page)
      expect(overlay.message).toBe(
        `Unhandled runtime error in src/browser-entry.js:1\n\nSyntaxError: ${message}`,
      )
      expect(overlay.file).toBe("src/browser-entry.js:1:19")
      await expect.poll(() => output).toContain(message)
      await page.close()
    })
  })
})
