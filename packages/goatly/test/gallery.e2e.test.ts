import fs from "node:fs"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { chromium, newPage, stopProcess, waitForOutput, freePort } from "./e2e-helpers"

/**
 * examples/gallery: gatsby-plugin-image (GatsbyImage, StaticImage), gatsby-plugin-sharp and
 * gatsby-transformer-sharp from npm, unchanged.
 */

const site = path.resolve(import.meta.dirname, "../../../examples/gallery")
const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")
const PORT = await freePort()
const DEV_PORT = await freePort()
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
      // (shown only when jobs are still running once the HTML is done: they may finish before)
      const waited = output.indexOf("Waiting for jobs to finish")
      if (waited > -1) expect(waited).toBeLessThan(output.indexOf("onPostBuild"))
      const { urls, missing } = staticFiles()
      expect(urls.size).toBeGreaterThan(20)
      expect(missing).toEqual([])
    })
  })

  describe("build with query workers", () => {
    // the photo pages' queries run in worker threads, which create the image jobs there
    let output = ""
    beforeAll(() => {
      output = build({ GOATLY_PARALLEL_QUERY_THRESHOLD: "1", GOATLY_WORKERS: "2" })
    })

    it("waits for the jobs the workers created", () => {
      expect(output).toMatch(/run page queries and build static HTML .* - 2 workers, 6 queries/)
      expect(staticFiles().missing).toEqual([])
    })
  })

  describe("gatsby serve", () => {
    let child: ChildProcess | undefined
    beforeAll(async () => {
      fs.writeFileSync(path.join(site, "public/.secret"), "secret")
      child = spawn(process.execPath, [bin, "serve", "-p", String(PORT)], {
        cwd: site,
        stdio: "pipe",
      })
      await waitForOutput(child, `localhost:${PORT}`, "serve")
    })
    afterAll(() => stopProcess(child))

    it("serves no dot files (like express.static)", async () => {
      expect((await fetch(`http://localhost:${PORT}/.secret`)).status).toBe(404)
    })

    it.skipIf(!chromium)(
      "shows the images after hydration and after client-side navigation",
      async () => {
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
        // (gatsby-plugin-sharp processes images eagerly on CI otherwise)
        env: { ...process.env, GATSBY_ENABLE_LAZY_IMAGES_IN_CI: "1" },
      })
      await waitForOutput(child, "/___graphql", "dev server")
    })
    afterAll(() => stopProcess(child))

    it("processes an image of a page query when the browser requests it (gatsby-plugin-sharp)", async () => {
      const html = await (await fetch(`http://localhost:${DEV_PORT}/`)).text()
      const url = html.match(/<source type="image\/avif" data-srcset="(\/static\/[^" ]+)/)![1]!
      // not processed before it is requested
      expect(fs.existsSync(path.join(site, "public", url))).toBe(false)
      const res = await fetch(`http://localhost:${DEV_PORT}${url}`)
      expect(res.status).toBe(200)
      expect(res.headers.get("content-type")).toBe("image/avif")
      expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(0)
    })
  })
})
