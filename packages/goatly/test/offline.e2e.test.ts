import fs from "node:fs"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { bin, chromium, freePort, newPage, stopProcess, waitForOutput } from "./e2e-helpers"

/**
 * gatsby-plugin-offline from npm, unchanged, with gatsby-plugin-manifest: the service worker it
 * generates in onPostBuild from webpack.stats.json, its app shell page, and pages served offline
 * by the service worker after they were visited or prefetched. The fixture is test/fixtures/offline.
 */

const site = path.resolve(import.meta.dirname, "fixtures/offline")
const PORT = await freePort()

const read = (p: string) => fs.readFileSync(path.join(site, "public", p), "utf8")

function build(args: string[] = []) {
  // (with retries: on Windows, the serve that ran before may not have released its files yet)
  const retry = { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }
  fs.rmSync(path.join(site, ".cache"), retry)
  fs.rmSync(path.join(site, "public"), retry)
  return execFileSync(process.execPath, [bin, "build", ...args], {
    cwd: site,
    encoding: "utf8",
    stdio: "pipe",
  })
}

/** the client entry: app-*.js at the root of public/ (where the plugin looks for it) */
const entry = () =>
  fs.readdirSync(path.join(site, "public")).find((f) => /^app-[\w-]+\.js$/.test(f))!

/** the URLs that sw.js precaches */
const precached = () => [...read("sw.js").matchAll(/"url": "([^"]+)"/g)].map((m) => m[1])

describe("e2e: gatsby-plugin-offline", () => {
  // (read by "build" and served by "serve"; "build --prefix-paths", last, replaces it)
  let output = ""
  beforeAll(() => {
    output = build()
  })

  describe("build", () => {
    it("names the client entry app-*.js at the root of public/, and removes webpack.stats.json", () => {
      expect(
        fs.readdirSync(path.join(site, "public")).filter((f) => /^app-[\w-]+\.js$/.test(f)),
      ).toEqual([entry()])
      // (written for the plugin's onPostBuild only)
      expect(fs.existsSync(path.join(site, "public/webpack.stats.json"))).toBe(false)
    })

    it("generates the service worker, which precaches the app, its app shell and the manifest", () => {
      expect(output).toMatch(/Generated public\/sw\.js, which will precache \d+ files/)
      const urls = precached()
      const app = entry()
      expect(urls).toEqual(
        expect.arrayContaining([
          app,
          // the app shell's chunk (from webpack.stats.json)
          expect.stringMatching(/^assets\/app-shell-[\w-]+\.js$/),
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

  describe.skipIf(!chromium)("serve", () => {
    let server: ChildProcess | undefined
    beforeAll(async () => {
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
                // the service worker has not created it yet: leave that to it (a database created
                // here has no "keyval" store, and the worker could not save anything in it)
                open.onupgradeneeded = () => open.transaction!.abort()
                open.addEventListener("error", (event) => {
                  event.preventDefault()
                  resolve({})
                })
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

  describe("build --prefix-paths", () => {
    beforeAll(() => {
      build(["--prefix-paths"])
    })

    it("looks for the client entry under the path prefix", () => {
      const app = entry()
      expect(precached()).toContain(app)
      const sw = read("sw.js")
      expect(sw).toContain(`caches.match(\`/site/${app}\`)`)
    })
  })
})
