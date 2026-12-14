import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { chromium, newPage, stopProcess, waitForOutput, removeSite, freePort } from "./e2e-helpers"

/**
 * gatsby-plugin-manifest from npm, unchanged: the files it writes in onPostBootstrap, the head tags
 * of its gatsby-ssr, its `localize` option (one manifest per language, swapped by its gatsby-browser
 * on client-side navigation) and pathPrefix. The fixture is test/fixtures/manifest.
 */

const site = path.resolve(import.meta.dirname, "fixtures/manifest")
const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")
const PORT = await freePort()

const read = (p: string) => fs.readFileSync(path.join(site, "public", p), "utf8")
const exists = (url: string) => fs.existsSync(path.join(site, "public", url.split("?")[0]!))
const manifest = (name = "manifest.webmanifest") => JSON.parse(read(name))
const head = (page: string) => {
  const html = read(page)
  return html.slice(0, html.indexOf("</head>"))
}
/** width and height of a PNG (its IHDR chunk) */
const pngSize = (file: string) => {
  const buf = fs.readFileSync(path.join(site, "public", file.split("?")[0]!))
  return [buf.readUInt32BE(16), buf.readUInt32BE(20)]
}

function build(args: string[] = [], env: Record<string, string> = {}) {
  return execFileSync(process.execPath, [bin, "build", ...args], {
    cwd: site,
    encoding: "utf8",
    stdio: "pipe",
    env: { ...process.env, ...env },
  })
}

function clean() {
  fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
  fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
}

const SIZES = [48, 72, 96, 144, 192, 256, 384, 512]

describe("e2e: gatsby-plugin-manifest", () => {
  describe("build", () => {
    // a copy of the icon, which a test changes
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-manifest-"))
    const icon = path.join(tmp, "icon.png")
    const env = { MANIFEST_ICON: icon }
    beforeAll(() => {
      fs.copyFileSync(path.join(site, "src/images/icon.png"), icon)
      clean()
      build([], env)
    })
    afterAll(() => removeSite(tmp))

    it("writes the manifest and the icons it generates from the source icon", () => {
      const m = manifest()
      expect(m).toMatchObject({
        name: "Manifest fixture",
        short_name: "Fixture",
        start_url: "/",
        lang: "en",
        theme_color: "#663399",
        display: "standalone",
      })
      // only the web app manifest's own keys (no plugin options)
      for (const key of ["icon", "localize", "cacheDigest", "legacy", "include_favicon", "plugins"])
        expect(m).not.toHaveProperty(key)
      expect(m.icons.map((i: any) => i.sizes)).toEqual(SIZES.map((s) => `${s}x${s}`))
      for (const [i, size] of SIZES.entries()) {
        expect(m.icons[i].src).toMatch(
          new RegExp(`^icons/icon-${size}x${size}\\.png\\?v=[0-9a-f]{32}$`),
        )
        expect(pngSize(m.icons[i].src)).toEqual([size, size])
      }
      expect(pngSize("favicon-32x32.png")).toEqual([32, 32])
    })

    it("puts its tags into <head>, with the icon's digest for cache busting", () => {
      const digest = manifest().icons[0].src.split("?v=")[1]
      const tags = head("index.html").match(
        /<(meta name="theme-color"|link rel="(icon|manifest|apple-touch-icon)")[^>]*>/g,
      )!
      expect(tags.slice(0, 3)).toEqual([
        '<meta name="theme-color" content="#663399"/>',
        `<link rel="icon" href="/favicon-32x32.png?v=${digest}" type="image/png"/>`,
        '<link rel="manifest" href="/manifest.webmanifest" crossorigin="anonymous"/>',
      ])
      expect(tags.slice(3)).toEqual(
        SIZES.map(
          (s) =>
            `<link rel="apple-touch-icon" sizes="${s}x${s}" href="/icons/icon-${s}x${s}.png?v=${digest}"/>`,
        ),
      )
    })

    it("writes a manifest per language and links it from that language's pages", () => {
      expect(manifest("manifest_de.webmanifest")).toMatchObject({
        name: "Manifest-Fixture",
        short_name: "DE",
        start_url: "/de/",
        lang: "de",
      })
      for (const page of ["de/index.html", "de/about/index.html"])
        expect(head(page)).toContain('<link rel="manifest" href="/manifest_de.webmanifest"')
      for (const page of ["index.html", "about/index.html"])
        expect(head(page)).toContain('<link rel="manifest" href="/manifest.webmanifest"')
    })

    it("updates the icons when the icon changes, without deleting the cache", () => {
      const before = manifest().icons[0].src
      // another valid PNG: the 192px icon the build wrote
      fs.copyFileSync(path.join(site, "public/icons/icon-192x192.png"), icon)
      const output = build([], env)
      expect(output).not.toContain("deleting the cache")
      const after = manifest().icons[0].src
      expect(after).not.toBe(before)
      expect(head("index.html")).toContain(`href="/${after.replace("48x48", "72x72")}"`)
      expect(pngSize(after)).toEqual([48, 48])
    })
  })

  describe("build with the other options", () => {
    beforeAll(() => {
      clean()
      build([], { MANIFEST_VARIANT: "options" })
    })

    it("follows cache_busting_mode, legacy, include_favicon, theme_color_in_head and crossOrigin", () => {
      const m = manifest()
      expect(m.icons).toHaveLength(SIZES.length)
      for (const i of m.icons) {
        // cache_busting_mode "name": the digest is in the file name
        expect(i.src).toMatch(/^icons\/icon-\d+x\d+-[0-9a-f]{32}\.png$/)
        expect(i.purpose).toBe("any maskable")
        expect(exists(i.src)).toBe(true)
      }
      const h = head("index.html")
      expect(h).toContain(
        '<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials"/>',
      )
      expect(h).not.toContain('rel="apple-touch-icon"')
      expect(h).not.toContain('rel="icon"')
      expect(h).not.toContain('name="theme-color"')
      expect(exists("favicon-32x32.png")).toBe(false)
    })
  })

  describe("build --prefix-paths", () => {
    beforeAll(() => {
      clean()
      build(["--prefix-paths"])
    })

    it("prefixes start_url, the icons and the head links", () => {
      const m = manifest()
      expect(m.start_url).toBe("/blog/")
      expect(m.icons[0].src).toMatch(/^\/blog\/icons\/icon-48x48\.png\?v=/)
      expect(manifest("manifest_de.webmanifest").start_url).toBe("/blog/de/")
      expect(head("index.html")).toContain('<link rel="manifest" href="/blog/manifest.webmanifest"')
      expect(head("de/index.html")).toContain(
        '<link rel="manifest" href="/blog/manifest_de.webmanifest"',
      )
    })
  })

  describe.skipIf(!chromium)("develop", () => {
    let child: ChildProcess | undefined
    beforeAll(async () => {
      clean()
      child = spawn(process.execPath, [bin, "develop", "-p", String(PORT)], {
        cwd: site,
        stdio: "pipe",
      })
      await waitForOutput(child, "/___graphql", "dev server")
    })
    afterAll(() => stopProcess(child))

    it("serves the manifest and the icons", async () => {
      const res = await fetch(`http://localhost:${PORT}/manifest_de.webmanifest`)
      expect(res.status).toBe(200)
      expect(res.headers.get("content-type")).toContain("application/manifest+json")
      expect((await res.json()).lang).toBe("de")
      const png = await fetch(`http://localhost:${PORT}/icons/icon-48x48.png`)
      expect(png.headers.get("content-type")).toBe("image/png")
    })

    it("swaps the manifest link on client-side navigation (its gatsby-browser)", async () => {
      const browser = await chromium.launch()
      try {
        const { page, errors } = await newPage(browser)
        const href = () =>
          page.evaluate(() => document.querySelector('link[rel="manifest"]')!.getAttribute("href"))
        await page.goto(`http://localhost:${PORT}/`)
        // (a click before hydration would be a full page load; the fixture's gatsby-browser sets it)
        await page.waitForFunction(() => (window as any).__initialClientRender === true)
        await page.evaluate(() => ((window as any).__notReloaded = true))
        await page.click("#next")
        await page.waitForURL(`**/de/about/`)
        await expect.poll(href).toBe("/manifest_de.webmanifest")
        await page.click("#next")
        await page.waitForURL(`http://localhost:${PORT}/`)
        await expect.poll(href).toBe("/manifest.webmanifest")
        expect(await page.evaluate(() => (window as any).__notReloaded)).toBe(true)
        expect(errors).toEqual([])
      } finally {
        await browser.close()
      }
    })
  })
})
