import fs from "node:fs"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { chromium, newPage, stopProcess, waitForOutput } from "./e2e-helpers"

/**
 * examples/gallery: gatsby-plugin-image (GatsbyImage, StaticImage), gatsby-plugin-sharp and
 * gatsby-transformer-sharp from npm, unchanged.
 */

const site = path.resolve(import.meta.dirname, "../../../examples/gallery")
const bin = path.resolve(import.meta.dirname, "../bin/little-gatsby.js")
const PORT = 9391
const read = (p: string) => fs.readFileSync(path.join(site, "public", p), "utf8")
const PAGES = ["index.html", "about/index.html", "photos/sea/index.html"]

function build(env: Record<string, string> = {}) {
  fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
  fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
  return execFileSync(process.execPath, [bin, "build"], {
    cwd: site,
    encoding: "utf8",
    stdio: "pipe",
    env: { ...process.env, ...env },
  })
}

/** the /static/ files (sharp's output) that the built pages reference, and those missing or empty */
function staticFiles() {
  const urls = new Set<string>()
  for (const page of PAGES)
    for (const [url] of read(page).matchAll(/\/static\/[^\s"',)&<]+/g)) urls.add(url)
  const missing = [...urls].filter((url) => {
    const file = path.join(site, "public", url)
    return !fs.existsSync(file) || fs.statSync(file).size === 0
  })
  return { urls, missing }
}

describe("e2e: the gallery example (gatsby-plugin-image, gatsby-plugin-sharp, gatsby-transformer-sharp)", () => {
  describe("build", () => {
    let output = ""
    beforeAll(() => {
      output = build()
    })

    it("renders GatsbyImage from gatsbyImageData (AVIF and WebP sources, blurred placeholder)", () => {
      const html = read("index.html")
      for (const name of ["dawn", "dusk", "forest", "sea"])
        expect(html).toMatch(
          new RegExp(`<img[^>]*data-src="/static/[^"]+/${name}\\.jpg"[^>]*alt="${name}"`),
        )
      expect(html).toMatch(/<source type="image\/avif" data-srcset="\/static\//)
      expect(html).toMatch(/<source type="image\/webp" data-srcset="\/static\//)
      expect(html).toContain('<img aria-hidden="true" data-placeholder-image=""')
      // gatsby-plugin-image's gatsby-ssr
      expect(html).toContain("<style>.gatsby-image-wrapper{position:relative;overflow:hidden}")
    })

    it("renders StaticImage in .tsx and .js files", () => {
      expect(read("index.html")).toMatch(/<img[^>]*data-src="\/static\/[^"]+\/icon\.png"/)
      expect(read("about/index.html")).toMatch(
        /<img[^>]*data-src="\/static\/[^"]+\/sea\.jpg"[^>]*alt="The sea"/,
      )
      for (const page of PAGES) expect(read(page)).not.toContain("No data found for image")
    })

    it("finishes the image jobs before onPostBuild, and every referenced image exists", () => {
      const waited = output.indexOf("Waiting for jobs to finish")
      expect(waited).toBeGreaterThan(-1)
      expect(waited).toBeLessThan(output.indexOf("onPostBuild"))
      const { urls, missing } = staticFiles()
      expect(urls.size).toBeGreaterThan(20)
      expect(missing).toEqual([])
    })
  })

  describe("build with query workers", () => {
    // the photo pages' queries run in worker threads, which create the image jobs there
    beforeAll(() => {
      build({ LITTLE_GATSBY_PARALLEL_QUERY_THRESHOLD: "1", LITTLE_GATSBY_WORKERS: "2" })
    })

    it("waits for the jobs the workers created", () => {
      expect(staticFiles().missing).toEqual([])
    })
  })

  describe.skipIf(!chromium)("in the browser", () => {
    let child: ChildProcess | undefined
    beforeAll(async () => {
      child = spawn(process.execPath, [bin, "serve", "-p", String(PORT)], {
        cwd: site,
        stdio: "pipe",
      })
      await waitForOutput(child, `localhost:${PORT}`, "serve")
    })
    afterAll(() => stopProcess(child))

    it("shows the images after hydration and after client-side navigation", async () => {
      const browser = await chromium.launch()
      try {
        const { page, errors } = await newPage(browser)
        // the main images that loaded and faded in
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
    })
  })
})
