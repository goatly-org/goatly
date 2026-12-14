import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { chromium, newPage, stopProcess, waitForOutput, freePort } from "./e2e-helpers"

/**
 * A plugin installed from npm that ships only TypeScript sources: gatsby-config.ts, gatsby-node.ts,
 * gatsby-ssr.tsx, gatsby-browser.ts, a .tsx page template and JSX in a .js file. Gatsby needs them
 * compiled to JavaScript first; goatly loads them as they are, in build and in develop.
 */

const pkgDir = path.resolve(import.meta.dirname, "..")
const bin = path.join(pkgDir, "bin/goatly.js")
const fixture = path.join(import.meta.dirname, "fixtures/npm-ts-plugin")
const DEVELOP_PORT = await freePort()

/** the fixture site in a temporary directory, with the plugin copied into node_modules like npm does */
function createSite(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-npm-ts-plugin-"))
  fs.cpSync(path.join(fixture, "site"), dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "npm-ts-plugin-site", private: true, type: "module" }),
  )
  const modules = path.join(dir, "node_modules")
  fs.mkdirSync(modules)
  fs.cpSync(
    path.join(fixture, "gatsby-plugin-ts-only"),
    path.join(modules, "gatsby-plugin-ts-only"),
    { recursive: true },
  )
  fs.symlinkSync(pkgDir, path.join(modules, "gatsby"), "dir")
  for (const name of ["react", "react-dom"])
    fs.symlinkSync(
      fs.realpathSync(path.join(pkgDir, "node_modules", name)),
      path.join(modules, name),
      "dir",
    )
  return dir
}

describe("e2e: npm plugin with TypeScript sources only", () => {
  let site: string
  beforeAll(() => {
    site = createSite()
  })
  afterAll(() => {
    // (Windows: files the stopped processes had open may be released a moment later)
    if (site) fs.rmSync(site, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  describe("build", () => {
    const read = (p: string) => fs.readFileSync(path.join(site, "public", p), "utf8")
    beforeAll(() => {
      execFileSync(process.execPath, [bin, "build"], {
        cwd: site,
        stdio: "pipe",
        env: { ...process.env, GOATLY_SILENT: "1" },
      })
    })

    it("loads the plugin's gatsby-config.ts and gatsby-node.ts (validated options, createPages)", () => {
      expect(read("index.html")).toContain('<p id="site-metadata">from-plugin-gatsby-config-ts</p>')
      const html = read("ts-plugin/index.html")
      expect(html).toContain("<h1>TS plugin page</h1>")
      expect(html).toContain('<p id="badge">from-options</p>')
    })

    it("runs the plugin's gatsby-ssr.tsx and bundles its gatsby-browser.ts", () => {
      expect(read("index.html")).toContain('<meta name="ts-plugin-ssr" content="ts-plugin"/>')
      const assets = path.join(site, "public/assets")
      const js = fs
        .readdirSync(assets)
        .filter((f) => f.endsWith(".js"))
        .map((f) => fs.readFileSync(path.join(assets, f), "utf8"))
        .join("\n")
      expect(js).toContain("tsPluginBrowser")
    })
  })

  describe("develop", () => {
    let child: ChildProcess
    const base = `http://localhost:${DEVELOP_PORT}`
    beforeAll(async () => {
      child = spawn(process.execPath, [bin, "develop", "-p", String(DEVELOP_PORT)], {
        cwd: site,
        stdio: "pipe",
      })
      await waitForOutput(child, "/___graphql", "dev server")
    })
    afterAll(() => stopProcess(child))

    it("server-renders with the plugin's gatsby-ssr.tsx and its .tsx page template", async () => {
      const index = await fetch(`${base}/`)
      expect(index.status).toBe(200)
      const html = await index.text()
      expect(html).toContain('<meta name="ts-plugin-ssr" content="ts-plugin"/>')
      expect(html).toContain('<p id="site-metadata">from-plugin-gatsby-config-ts</p>')
      const demo = await fetch(`${base}/ts-plugin/`)
      expect(demo.status).toBe(200)
      expect(await demo.text()).toContain('<p id="badge">from-options</p>')
    })

    it("serves the plugin's TypeScript and JSX files compiled to JavaScript", async () => {
      const get = async (file: string) => {
        const res = await fetch(`${base}/node_modules/gatsby-plugin-ts-only/${file}`)
        expect(res.status, file).toBe(200)
        return res.text()
      }
      const browser = await get("gatsby-browser.ts")
      expect(browser).toContain("tsPluginBrowser")
      expect(browser).not.toMatch(/import type|as string/)
      expect(await get("marker.mts")).not.toContain(": string")
      expect(await get("templates/demo.tsx")).not.toMatch(/type Context|<main>/)
      expect(await get("templates/badge.js")).not.toContain('<p id="badge">')
    })

    it.skipIf(!chromium)("runs the plugin's gatsby-browser.ts and hydrates its page", async () => {
      const browser = await chromium.launch()
      try {
        const { page, errors } = await newPage(browser)
        await page.goto(`${base}/ts-plugin/`)
        await page.waitForFunction(() => (window as any).__initialClientRender === true)
        expect(await page.evaluate(() => document.documentElement.dataset.tsPluginBrowser)).toBe(
          "ts-plugin",
        )
        expect(await page.textContent("#badge")).toBe("from-options")
        expect(errors).toEqual([])
      } finally {
        await browser.close()
      }
    })
  })
})
