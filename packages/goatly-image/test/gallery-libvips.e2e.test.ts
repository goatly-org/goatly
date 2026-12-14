import fs from "node:fs"
import path from "node:path"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  chromium,
  newPage,
  stopProcess,
  waitForOutput,
  freePort,
} from "../../goatly/test/e2e-helpers"
import { hasNative } from "../src/node/native"

/**
 * examples/gallery-libvips: examples/gallery with @goatly/image instead of gatsby-plugin-image,
 * gatsby-plugin-sharp and gatsby-transformer-sharp (skipped where the addon isn't built).
 */

const site = path.resolve(import.meta.dirname, "../../../examples/gallery-libvips")
const bin = path.resolve(import.meta.dirname, "../../goatly/bin/goatly.js")
const PORT = await freePort()
const DEV_PORT = await freePort()
const read = (p: string) => fs.readFileSync(path.join(site, "public", p), "utf8")
const PAGES = ["index.html", "about/index.html", "photos/sea/index.html", "legacy/index.html"]

function build(env: Record<string, string> = {}) {
  fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
  fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
  // (stdout and stderr: warnings are written to stderr)
  const result = spawnSync(process.execPath, [bin, "build"], {
    cwd: site,
    encoding: "utf8",
    stdio: "pipe",
    env: { ...process.env, ...env },
  })
  const output = `${result.stdout}${result.stderr}`
  if (result.status !== 0) throw new Error(`The build failed:\n${output}`)
  return output
}

/** the /static/ files that the built pages and their page data reference, and those missing */
function staticFiles() {
  const urls = new Set<string>()
  const files = [
    ...PAGES,
    ...PAGES.map(
      (p) => `page-data/${p.replace(/(^|\/)index\.html$/, "") || "index"}/page-data.json`,
    ),
  ]
  for (const file of files)
    for (const [url] of read(file)
      .replace(/\\n/g, " ")
      .matchAll(/\/static\/[^\s"',)&<\\]+/g))
      urls.add(decodeURIComponent(url))
  const missing = [...urls].filter((url) => {
    const file = path.join(site, "public", url)
    return !fs.existsSync(file) || fs.statSync(file).size === 0
  })
  return { urls, missing }
}

const pageData = (page: string) =>
  JSON.parse(read(`page-data/${page}/page-data.json`)).result.data as Record<string, any>

describe.skipIf(!hasNative())("e2e: the gallery example with @goatly/image (libvips)", () => {
  describe("build", () => {
    let output = ""
    beforeAll(() => {
      output = build()
    })

    it("resolves gatsbyImageData (gatsby-transformer-sharp's syntax) to GatsbyImage's data", () => {
      const { allFile } = pageData("index")
      const image = allFile.nodes[0].childImageSharp.gatsbyImageData
      expect(image).toMatchObject({ layout: "constrained", width: 600, height: 400 })
      expect(image.placeholder.fallback).toMatch(/^data:image\/jpeg;base64,/)
      expect(image.images.fallback.srcSet.split(",\n").map((s: string) => s.split(" ")[1])).toEqual(
        ["150w", "300w", "600w", "1200w"],
      )
      expect(image.images.sources.map((s: { type: string }) => s.type)).toEqual([
        "image/avif",
        "image/webp",
      ])
      const photo = pageData("photos/sea").file.childImageSharp.gatsbyImageData
      expect(photo).toMatchObject({
        layout: "fullWidth",
        backgroundColor: expect.stringMatching(/^#[0-9a-f]{6}$/),
      })
      // (the breakpoints of the query: the source is wider than both)
      expect(photo.images.fallback.srcSet).toMatch(/ 480w,\n[^,]+ 960w$/)
    })

    it("resolves fixed, fluid, resize and original", () => {
      const sharp = pageData("legacy").file.childImageSharp
      expect(sharp.fixed).toMatchObject({ width: 200, height: 150 })
      expect(sharp.fixed.srcSet).toMatch(/ 1x,\n.* 1\.5x,\n.* 2x$/)
      expect(sharp.fixed.base64).toMatch(/^data:image\/jpeg;base64,/)
      expect(sharp.fluid).toMatchObject({ sizes: "(max-width: 640px) 100vw, 640px" })
      expect(sharp.fluid.srcSetWebp).toMatch(/\.webp 320w/)
      expect(sharp.resize).toMatchObject({ width: 240, height: 160 })
      expect(sharp.resize.src).toMatch(/\.png$/)
      expect(sharp.original).toMatchObject({ width: 1600, height: 1067 })
      expect(sharp.original.src).toMatch(/^\/static\/forest-[0-9a-f]+\.jpg$/)
      expect(output).toContain(`The "fixed" and "fluid" resolvers are now deprecated`)
    })

    it("renders GatsbyImage and StaticImage (in .tsx, and in .js imported from gatsby-plugin-image)", () => {
      const html = read("index.html")
      for (const name of ["dawn", "dusk", "forest", "sea"])
        expect(html).toMatch(
          new RegExp(`<img[^>]*data-src="/static/[^"]+/${name}\\.jpg"[^>]*alt="${name}"`),
        )
      expect(html).toMatch(/<source type="image\/avif" data-srcset="\/static\//)
      expect(html).toContain('<img aria-hidden="true" data-placeholder-image=""')
      // the plugin's gatsby-ssr
      expect(html).toContain("<style>.gatsby-image-wrapper{position:relative;overflow:hidden}")
      expect(html).toMatch(/<img[^>]*data-src="\/static\/[^"]+\/icon\.png"/)
      expect(read("about/index.html")).toMatch(
        /<img[^>]*data-src="\/static\/[^"]+\/sea\.jpg"[^>]*alt="The sea"/,
      )
      expect(output).not.toContain("Image not loaded")
    })

    it("writes every referenced image", () => {
      const { urls, missing } = staticFiles()
      expect(urls.size).toBeGreaterThan(40)
      expect(missing).toEqual([])
    })
  })

  describe("build with query workers", () => {
    let output = ""
    beforeAll(() => {
      output = build({ GOATLY_PARALLEL_QUERY_THRESHOLD: "1", GOATLY_WORKERS: "2" })
    })

    it("processes the images of the workers' queries, without waiting for the plugin cache", () => {
      expect(output).toMatch(/run page queries and build static HTML .* - 2 workers, 7 queries/)
      expect(output).not.toContain("database is locked")
      expect(staticFiles().missing).toEqual([])
    })
  })

  describe("gatsby serve", () => {
    let child: ChildProcess | undefined
    beforeAll(async () => {
      if (!fs.existsSync(path.join(site, "public/index.html"))) build()
      child = spawn(process.execPath, [bin, "serve", "-p", String(PORT)], {
        cwd: site,
        stdio: "pipe",
      })
      await waitForOutput(child, `localhost:${PORT}`, "serve")
    })
    afterAll(() => stopProcess(child))

    it.skipIf(!chromium)(
      "shows the images after hydration and after client-side navigation",
      async () => {
        const browser = await chromium.launch()
        try {
          const { page, errors } = await newPage(browser)
          const shown = () =>
            page.$$eval(
              "img[data-main-image]",
              (imgs: HTMLImageElement[]) =>
                imgs.filter(
                  (img) =>
                    img.complete && img.naturalWidth > 0 && getComputedStyle(img).opacity === "1",
                ).length,
            )
          await page.goto(`http://localhost:${PORT}/`)
          await expect.poll(shown).toBe(5)
          await page.evaluate(() => ((window as any).__notReloaded = true))
          await page.click('a[href="/photos/dusk/"]')
          await page.waitForURL("**/photos/dusk/")
          await expect.poll(shown).toBe(1)
          await page.click('a[href="/"]')
          await page.click('a[href="/about/"]')
          await page.waitForURL("**/about/")
          await expect.poll(shown).toBe(1)
          expect(await page.evaluate(() => (window as any).__notReloaded)).toBe(true)
          expect(errors).toEqual([])
        } finally {
          await browser.close()
        }
      },
    )
  })

  describe("develop", () => {
    let child: ChildProcess | undefined
    beforeAll(async () => {
      fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
      fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
      child = spawn(process.execPath, [bin, "develop", "-p", String(DEV_PORT)], {
        cwd: site,
        stdio: "pipe",
        env: { ...process.env, GATSBY_ENABLE_LAZY_IMAGES_IN_CI: "1" },
      })
      await waitForOutput(child, "/___graphql", "dev server")
    })
    afterAll(() => stopProcess(child))

    it("processes the images of page queries and StaticImage when the browser requests them", async () => {
      for (const [page, pattern] of [
        ["/", /<source type="image\/avif" data-srcset="(\/static\/[^" ]+)/],
        ["/about/", /data-src="(\/static\/[^"]+\/sea\.jpg)"/],
      ] as const) {
        const html = await (await fetch(`http://localhost:${DEV_PORT}${page}`)).text()
        const url = html.match(pattern)![1]!
        // not processed before it is requested
        expect(fs.existsSync(path.join(site, "public", url))).toBe(false)
        const res = await fetch(`http://localhost:${DEV_PORT}${url}`)
        expect(res.status).toBe(200)
        expect(res.headers.get("content-type")).toBe(
          url.endsWith(".avif") ? "image/avif" : "image/jpeg",
        )
        expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(0)
      }
      expect((await fetch(`http://localhost:${DEV_PORT}/static/0123/abcd/none.jpg`)).status).toBe(
        404,
      )
    })
  })
})
