import fs from "node:fs"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { chromium, newPage, stopProcess, waitForOutput } from "./e2e-helpers"

/**
 * gatsby-plugin-theme-ui from npm, unchanged, with theme-ui: the site's theme in
 * src/gatsby-plugin-theme-ui/index.js (which shadows the plugin's src/index.js), the sx prop with
 * theme-ui as the `@jsxImportSource` and with the classic `@jsx jsx` pragma, theme-ui components, the
 * plugin's color mode flash script and switching color modes after hydration. The fixture is
 * test/fixtures/theme-ui.
 */

const site = path.resolve(import.meta.dirname, "fixtures/theme-ui")
const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")
const SERVE_PORT = 9543
const DEVELOP_PORT = 9544

const read = (p: string) => fs.readFileSync(path.join(site, "public", p), "utf8")

function clean() {
  fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
  fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
}

function expectThemedHtml(index: string, about: string) {
  // the colors of the shadowed theme, as CSS custom properties, with its dark mode
  expect(index).toContain("--theme-ui-colors-primary:#663399;")
  expect(index).toContain(
    "html.theme-ui-dark,.theme-ui-dark html{--theme-ui-colors-text:#f0f0f0;--theme-ui-colors-background:#101020;--theme-ui-colors-primary:#ff99cc;}",
  )
  // the theme's styles.root and fonts
  expect(index).toContain("html{font-family:Georgia,serif;")
  // sx with theme-ui as the JSX import source: a theme color, and a space scale step (space[4] = 32px)
  expect(index).not.toContain('sx="')
  expect(index).toMatch(/\.css-[a-z0-9]+\{color:var\(--theme-ui-colors-primary\);\}/)
  expect(index).toMatch(/\.css-[a-z0-9]+\{margin-top:32px;font-weight:700;\}/)
  // sx with the classic `@jsx jsx` pragma
  expect(about).not.toContain('sx="')
  expect(about).toMatch(
    /\.css-[a-z0-9]+\{color:var\(--theme-ui-colors-primary\);font-family:Georgia,serif;\}/,
  )
  expect(about).toMatch(/<h1 id="about" class="css-[a-z0-9]+">About<\/h1>/)
}

/** the page in the browser: hydrated, themed, and switching to the dark color mode */
async function checkColorModes(page: any, url: string) {
  await page.goto(url)
  const color = () => page.evaluate(() => getComputedStyle(document.querySelector("#title")!).color)
  expect(await color()).toBe("rgb(102, 51, 153)")
  await expect
    .poll(async () => {
      await page.click("#mode")
      return page.textContent("#mode")
    })
    .toBe("Mode: dark")
  expect(await color()).toBe("rgb(255, 153, 204)")
  expect(await page.evaluate(() => localStorage.getItem("theme-ui-color-mode"))).toBe("dark")
  // the next load starts in the stored mode (the plugin's flash script sets it before hydration,
  // then theme-ui's provider takes over)
  await page.reload()
  await expect.poll(() => page.textContent("#mode")).toBe("Mode: dark")
  expect(await color()).toBe("rgb(255, 153, 204)")
}

describe("e2e: gatsby-plugin-theme-ui", () => {
  describe("build", () => {
    beforeAll(() => {
      clean()
      execFileSync(process.execPath, [bin, "build"], { cwd: site, stdio: "pipe" })
    })

    it("applies the theme of src/gatsby-plugin-theme-ui and compiles the sx prop", () => {
      expectThemedHtml(read("index.html"), read("about/index.html"))
    })

    it("injects the color mode flash script before the page", () => {
      const html = read("index.html")
      const script = html.indexOf("localStorage.getItem('theme-ui-color-mode')")
      expect(script).toBeGreaterThan(-1)
      expect(script).toBeLessThan(html.indexOf('<div id="___gatsby"'))
    })

    it.skipIf(!chromium)("hydrates and switches color modes", async () => {
      const server = spawn(process.execPath, [bin, "serve", "-p", String(SERVE_PORT)], {
        cwd: site,
        stdio: "pipe",
      })
      try {
        await waitForOutput(server, "You can now view", "serve")
        const browser = await chromium.launch()
        try {
          const { page, errors } = await newPage(browser)
          await checkColorModes(page, `http://localhost:${SERVE_PORT}/`)
          expect(errors).toEqual([])
        } finally {
          await browser.close()
        }
      } finally {
        await stopProcess(server)
      }
    })
  })

  describe.skipIf(!chromium)("develop", () => {
    let child: ChildProcess | undefined
    beforeAll(async () => {
      clean()
      child = spawn(process.execPath, [bin, "develop", "-p", String(DEVELOP_PORT)], {
        cwd: site,
        stdio: "pipe",
      })
      await waitForOutput(child, "/___graphql", "dev server")
    })
    afterAll(() => stopProcess(child))

    it("server-renders the themed pages", async () => {
      const get = async (p: string) => (await fetch(`http://localhost:${DEVELOP_PORT}${p}`)).text()
      expectThemedHtml(await get("/"), await get("/about/"))
    })

    it("hydrates and switches color modes in the browser", async () => {
      const browser = await chromium.launch()
      try {
        const { page, errors } = await newPage(browser)
        await checkColorModes(page, `http://localhost:${DEVELOP_PORT}/`)
        expect(errors).toEqual([])
      } finally {
        await browser.close()
      }
    })
  })
})
