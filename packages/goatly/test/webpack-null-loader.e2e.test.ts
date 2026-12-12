import fs from "node:fs"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { chromium, newPage, stopProcess, waitForOutput } from "./e2e-helpers"

/**
 * The most common onCreateWebpackConfig idiom of Gatsby sites: a `null-loader` rule for the
 * build-html/develop-html stages keeps modules that touch `window` when they are imported out of
 * SSR. The fixture (test/fixtures/webpack-null-loader) imports a package from node_modules and a
 * module of its own that both throw without `window`; the browser still gets the real modules.
 */

const site = path.resolve(import.meta.dirname, "fixtures/webpack-null-loader")
const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")
const SERVE_PORT = 9463
const DEVELOP_PORT = 9464

const main = (html: string) => html.match(/<main>.*<\/main>/)?.[0]
const EXPECTED_MAIN =
  '<main><h1 id="title">Rendered without window</h1><p id="reveal">not revealed</p><p id="local"></p></main>'

function clean() {
  fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
  fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
}

/** in the browser, the real modules run (in an effect) */
async function expectRealModulesInBrowser(url: string) {
  const browser = await chromium.launch()
  try {
    const { page, errors } = await newPage(browser)
    await page.goto(url)
    await expect.poll(() => page.textContent("#reveal")).toBe("revealed by browser-only-lib")
    expect(await page.textContent("#local")).toBe(
      "local default export | local module ran (width known) | browser-only-lib:real",
    )
    expect(errors).toEqual([])
  } finally {
    await browser.close()
  }
}

describe("e2e: onCreateWebpackConfig null-loader rules", () => {
  describe("build", () => {
    beforeAll(() => {
      clean()
      execFileSync(process.execPath, [bin, "build"], { cwd: site, stdio: "pipe" })
    })

    it("renders the page with empty modules in place of the browser-only ones", () => {
      const html = fs.readFileSync(path.join(site, "public/index.html"), "utf8")
      expect(main(html)).toBe(EXPECTED_MAIN)
    })

    it("keeps the real modules in the browser bundle, and out of the SSR bundle", () => {
      const read = (dir: string) =>
        fs
          .readdirSync(dir, { recursive: true, encoding: "utf8" })
          .filter((f) => /\.m?js$/.test(f))
          .map((f) => fs.readFileSync(path.join(dir, f), "utf8"))
          .join("\n")
      const client = read(path.join(site, "public/assets"))
      expect(client).toContain("browser-only-lib:real")
      expect(client).toContain("local module ran")
      const ssr = read(path.join(site, ".cache/page-ssr"))
      expect(ssr).not.toContain("browser-only-lib:real")
      expect(ssr).not.toContain("local module ran")
    })

    describe.skipIf(!chromium)("in the browser", () => {
      let server: ChildProcess | undefined
      beforeAll(async () => {
        server = spawn(process.execPath, [bin, "serve", "-p", String(SERVE_PORT)], {
          cwd: site,
          stdio: "pipe",
        })
        await waitForOutput(server, "You can now view", "serve")
      })
      afterAll(() => stopProcess(server))

      it("runs the real modules", () =>
        expectRealModulesInBrowser(`http://localhost:${SERVE_PORT}/`))
    })
  })

  describe("develop", () => {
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

    it("renders the page with empty modules in dev SSR (an external package and a site module)", async () => {
      const res = await fetch(`http://localhost:${DEVELOP_PORT}/`, {
        headers: { accept: "text/html" },
      })
      expect(res.status).toBe(200)
      expect(main(await res.text())).toBe(EXPECTED_MAIN)
    })

    it.skipIf(!chromium)("runs the real modules in the browser", () =>
      expectRealModulesInBrowser(`http://localhost:${DEVELOP_PORT}/`),
    )
  })
})
