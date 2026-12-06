import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { chromium, newPage, removeSite, stopProcess, waitForOutput } from "./e2e-helpers"

/**
 * develop's own 404 page (a URL without a page, in a site without a 404 page) runs the site in the
 * browser, as Gatsby's development 404 page does: `onClientEntry` runs, and a browser redirect of
 * the URL (createRedirect with `redirectInBrowser`) is followed. Sites redirect old URLs that way,
 * and a build serves those from the host's 404.html or a redirect page.
 */

const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")
const PORT = 9421

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "dev-not-found-site", private: true, type: "module" }),
  "gatsby-config.js": `export default { trailingSlash: "always" }\n`,
  "gatsby-node.js": `export const createPages = ({ actions }) => {
  const redirectInBrowser = true
  actions.createRedirect({ fromPath: "/old", toPath: "/new/", isPermanent: true, redirectInBrowser })
  actions.createRedirect({ fromPath: "/Docs/Old.html", toPath: "/new/", redirectInBrowser, ignoreCase: true })
  // (one for the host: the browser doesn't follow it)
  actions.createRedirect({ fromPath: "/host-only", toPath: "/new/" })
}
`,
  "gatsby-browser.js": `export const onClientEntry = () => {
  window.__clientEntries = (window.__clientEntries || 0) + 1
}
`,
  "src/pages/index.tsx": "export default function Index() { return <h1>index</h1> }\n",
  "src/pages/new.tsx": "export default function New() { return <h1>new</h1> }\n",
}

describe("e2e: develop's 404 page of a site without a 404 page", () => {
  let dir: string
  let child: ChildProcess | undefined
  let browser: any
  const url = (pathname: string) => `http://localhost:${PORT}${pathname}`
  /** a page with its errors, without the one for the 404 status of the document itself */
  const open = async () => {
    const { page, errors } = await newPage(browser, { warnings: true })
    return { page, errors: () => errors.filter((e) => !e.includes("status of 404")) }
  }

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-dev-not-found-"))
    fs.symlinkSync(
      fs.realpathSync(path.join(import.meta.dirname, "fixtures/kitchen-sink/node_modules")),
      path.join(dir, "node_modules"),
      "dir",
    )
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
      fs.writeFileSync(path.join(dir, file), content)
    }
    child = spawn(process.execPath, [bin, "develop", "-p", String(PORT)], {
      cwd: dir,
      stdio: "pipe",
    })
    await waitForOutput(child, "/___graphql", "dev server")
    if (chromium) browser = await chromium.launch()
  })
  afterAll(async () => {
    await browser?.close()
    await stopProcess(child)
    removeSite(dir)
  })

  it("serves the 404 page with the site's client entry", async () => {
    // (also for a URL that cannot be decoded, which Vite's HTML transform doesn't take)
    for (const pathname of ["/nowhere/", "/old", "/host-only", "/100%", "/a%zz/"]) {
      const res = await fetch(url(pathname), { headers: { accept: "text/html" } })
      const html = await res.text()
      expect([pathname, res.status]).toEqual([pathname, 404])
      expect(html).toContain("<h1>404: page not found</h1>")
      expect(html).toContain("window.___devNotFound=true")
      expect(html).toMatch(/<script type="module" src="[^"]*\/runtime\/client-entry\.js">/)
      // (Vite's client, as on the pages)
      expect(html).toContain('src="/@vite/client"')
    }
  })

  it.skipIf(!chromium)("follows the browser redirect of a URL without a page", async () => {
    for (const from of ["/old", "/old/", "/docs/old.html"]) {
      const { page, errors } = await open()
      await page.goto(url(from))
      await page.waitForURL(url("/new/"))
      await page.waitForSelector("h1:text-is('new')")
      expect([from, errors()]).toEqual([from, []])
      await page.close()
    }
  })

  it.skipIf(!chromium)("runs onClientEntry and keeps the 404 page of other URLs", async () => {
    for (const pathname of ["/nowhere/", "/host-only"]) {
      const { page, errors } = await open()
      await page.goto(url(pathname))
      await page.waitForFunction(() => (window as any).__clientEntries === 1)
      expect(page.url()).toBe(url(pathname))
      expect(await page.textContent("h1")).toBe("404: page not found")
      expect([pathname, errors()]).toEqual([pathname, []])
      await page.close()
    }
  })

  it.skipIf(!chromium)("loads the document when the site navigates", async () => {
    // (the 404 page renders no router: e.g. gatsby-plugin-catch-links, which calls navigate() for
    // a click on a link of the page list)
    for (const replace of [false, true]) {
      const { page, errors } = await open()
      await page.goto(url("/nowhere/"))
      await page.waitForFunction(() => (window as any).__clientEntries === 1)
      await page.evaluate(
        (replace: boolean) => (window as any).___navigate("/new/", { replace }),
        replace,
      )
      await page.waitForURL(url("/new/"))
      await page.waitForSelector("h1:text-is('new')")
      // a redirect is followed first, as on the site's pages
      await page.goto(url("/nowhere/"))
      await page.waitForFunction(() => (window as any).__clientEntries === 1)
      await page.evaluate(() => (window as any).___navigate("/old"))
      await page.waitForURL(url("/new/"))
      await page.waitForSelector("h1:text-is('new')")
      expect([replace, errors()]).toEqual([replace, []])
      await page.close()
    }
  })

  it.skipIf(!chromium)("shows the page of the URL once its file is added", async () => {
    // (Vite's client reloads the 404 page, as it reloads the site's pages)
    const { page, errors } = await open()
    await page.goto(url("/added/"))
    await page.waitForFunction(() => (window as any).__clientEntries === 1)
    expect(await page.textContent("h1")).toBe("404: page not found")
    fs.writeFileSync(
      path.join(dir, "src/pages/added.tsx"),
      "export default function Added() { return <h1>added</h1> }\n",
    )
    await page.waitForSelector("h1:text-is('added')", { timeout: 20_000 })
    expect(page.url()).toBe(url("/added/"))
    expect(errors()).toEqual([])
    await page.close()
  })
})
