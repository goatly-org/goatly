import fs from "node:fs"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { chromium, newPage, stopProcess, waitForOutput } from "./e2e-helpers"

/**
 * gatsby-plugin-offline from npm, unchanged, with gatsby-plugin-manifest: the service worker it
 * generates in onPostBuild from webpack.stats.json, its app shell page, and pages served offline
 * by the service worker after they were visited or prefetched. The fixture is test/fixtures/offline.
 */

const site = path.resolve(import.meta.dirname, "fixtures/offline")
const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")
const PORT = 9531

const read = (p: string) => fs.readFileSync(path.join(site, "public", p), "utf8")

function build(args: string[] = []) {
  fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
  fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
  return execFileSync(process.execPath, [bin, "build", ...args], {
    cwd: site,
    encoding: "utf8",
    stdio: "pipe",
  })
}

/** the URLs that sw.js precaches */
const precached = () => [...read("sw.js").matchAll(/"url": "([^"]+)"/g)].map((m) => m[1])

describe("e2e: gatsby-plugin-offline", () => {
  describe("build", () => {
    let output = ""
    beforeAll(() => {
      output = build()
    })

    it("writes webpack.stats.json with the files of the client entry and the page components", () => {
      const { assetsByChunkName: stats } = JSON.parse(read("webpack.stats.json"))
      // the client entry at the root of public/, named app-*.js, as Gatsby writes it
      expect(stats.app[0]).toMatch(/^app-[\w-]+\.js$/)
      expect(stats["webpack-runtime"]).toEqual([])
      for (const name of [
        "component---src-pages-index-jsx",
        "component---src-pages-posts-first-jsx",
        "component---cache-caches-gatsby-plugin-offline-app-shell-js",
      ]) {
        expect(stats[name].length).toBeGreaterThan(0)
        for (const file of stats[name])
          expect(fs.existsSync(path.join(site, "public", file))).toBe(true)
      }
      // (the layout, a chunk of its own, with the page components that import it)
      expect(stats["component---src-pages-index-jsx"]).toHaveLength(2)
    })

    it("generates the service worker, which precaches the app, its app shell and the manifest", () => {
      expect(output).toMatch(/Generated public\/sw\.js, which will precache \d+ files/)
      const urls = precached()
      const app = JSON.parse(read("webpack.stats.json")).assetsByChunkName.app[0]
      expect(urls).toEqual(
        expect.arrayContaining([
          app,
          "offline-plugin-app-shell-fallback/index.html",
          "manifest.webmanifest",
        ]),
      )
      // serves pages offline only when the client entry is cached
      expect(read("sw.js")).toContain(`caches.match(\`/${app}\`)`)
      expect(read("offline-plugin-app-shell-fallback/index.html")).toContain(
        'window.pagePath="/offline-plugin-app-shell-fallback/"',
      )
    })
  })

  describe("build --prefix-paths", () => {
    beforeAll(() => {
      build(["--prefix-paths"])
    })

    it("looks for the client entry under the path prefix", () => {
      const app = JSON.parse(read("webpack.stats.json")).assetsByChunkName.app[0]
      expect(precached()).toContain(app)
      const sw = read("sw.js")
      expect(sw).toContain(`caches.match(\`/site/${app}\`)`)
    })
  })

  describe.skipIf(!chromium)("serve", () => {
    let server: ChildProcess | undefined
    beforeAll(async () => {
      build()
      server = spawn(process.execPath, [bin, "serve", "-p", String(PORT)], {
        cwd: site,
        stdio: "pipe",
      })
      await waitForOutput(server, "You can now view", "serve")
    })
    afterAll(() => stopProcess(server))

    it("serves visited and prefetched pages offline, at their own URLs", async () => {
      const browser = await chromium.launch()
      try {
        const context = await browser.newContext()
        const { page, errors } = await newPage(context)
        const base = `http://localhost:${PORT}`
        await page.goto(`${base}/`)
        await page.waitForFunction(() => (window as any).__initialClientRender === true)
        // the service worker takes over the page (clientsClaim) and caches its files
        await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
        // the pages the links prefetch, with their files (getResourceURLsForPathname)
        const resources = async (): Promise<Record<string, string[]>> =>
          page.evaluate(
            () =>
              new Promise<Record<string, string[]>>((resolve) => {
                const open = indexedDB.open("keyval-store")
                open.onsuccess = () => {
                  const out: Record<string, string[]> = {}
                  const cursor = open.result
                    .transaction("keyval")
                    .objectStore("keyval")
                    .openCursor()
                  cursor.onsuccess = () => {
                    const c = cursor.result
                    if (!c) return resolve(out)
                    out[String(c.key)] = c.value
                    c.continue()
                  }
                }
              }),
          )
        await expect
          .poll(async () => Object.keys(await resources()).sort(), { timeout: 15_000 })
          .toEqual([
            "resources:/",
            "resources:/about/",
            "resources:/posts/first/",
            "resources:/posts/second/",
          ])
        const files = (await resources())["resources:/posts/first/"]!
        expect(files.at(-1)).toBe("/page-data/posts/first/page-data.json")
        expect(files.filter((f) => f.endsWith(".js"))).toHaveLength(2)
        // everything they list is cached before the test goes offline
        await expect
          .poll(
            async () =>
              page.evaluate(
                async (urls: string[]) => {
                  for (const url of urls) if (!(await caches.match(url))) return false
                  return true
                },
                Object.values(await resources()).flat(),
              ),
            { timeout: 15_000 },
          )
          .toBe(true)

        // offline, without the browser's HTTP cache: only the service worker answers
        const cdp = await context.newCDPSession(page)
        await cdp.send("Network.clearBrowserCache")
        await context.setOffline(true)
        for (const [url, heading] of [
          ["/about/", "About"],
          ["/posts/second/", "Post second"],
          ["/", "Home"],
        ]) {
          const res = await page.goto(`${base}${url}`)
          expect(res.fromServiceWorker()).toBe(true)
          await expect.poll(() => page.locator("h1").textContent()).toBe(heading)
          // the app shell's HTML: its own path is not put in the URL
          expect(new URL(page.url()).pathname).toBe(url)
        }
        // client-side navigation offline
        await page.waitForFunction(() => (window as any).__initialClientRender === true)
        await page.click('a[href="/posts/first/"]')
        await expect.poll(() => page.locator("h1").textContent()).toBe("Post first")
        expect(errors.filter((e) => !e.includes("Failed to load resource"))).toEqual([])
      } finally {
        await browser.close()
      }
    })
  })
})
