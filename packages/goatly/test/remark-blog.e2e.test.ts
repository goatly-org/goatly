import fs from "node:fs"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { chromium, newPage, stopProcess, waitForOutput } from "./e2e-helpers"

/**
 * The plugins of gatsby-starter-blog and of the blogs built from it, from npm and unchanged:
 * gatsby-transformer-remark with gatsby-remark-images, -responsive-iframe, -autolink-headers,
 * -prismjs, -copy-linked-files and -smartypants, gatsby-plugin-feed (its `query`/`serialize`
 * options, rss.xml in onPostBuild), gatsby-plugin-google-gtag and gatsby-plugin-catch-links, next
 * to gatsby-plugin-image/sharp. The fixture is test/fixtures/remark-blog, the starter's CommonJS
 * gatsby-config and gatsby-node with those plugins added.
 */

const site = path.resolve(import.meta.dirname, "fixtures/remark-blog")
const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")
const PORT = 9431
const DEV_PORT = 9432

const read = (p: string) => fs.readFileSync(path.join(site, "public", p), "utf8")
const head = (page: string) => {
  const html = read(page)
  return html.slice(0, html.indexOf("</head>"))
}
/** the HTML that gatsby-transformer-remark rendered for a post, as the template inserts it */
const postBody = (page: string) => {
  const html = read(page)
  const start = html.indexOf('<section id="post-body"')
  if (start === -1) throw new Error(`no <section id="post-body"> in ${page}`)
  return html.slice(start, html.indexOf("</section>", start))
}

function clean() {
  fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
  fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
}

/**
 * Clicks the in-content link to /other/ (a plain `<a>` in the post's HTML, not a `Link`) and checks
 * that gatsby-plugin-catch-links turned it into a client-side navigation. In a production build,
 * also that gatsby-plugin-google-gtag's onRouteUpdate reported the page view (the plugin does
 * nothing in develop). Requests to Google are answered with an empty script, so the inline `gtag()`
 * stub of its gatsby-ssr only fills `dataLayer`, and the post's YouTube embed gets an empty page.
 */
async function checkCatchLinks(origin: string, { pageView }: { pageView: boolean }) {
  const browser = await chromium.launch()
  try {
    const { page, errors } = await newPage(browser)
    // (no requests to the network: gtag.js and the post's YouTube embed)
    await page.route("https://www.googletagmanager.com/**", (route: any) =>
      route.fulfill({ contentType: "text/javascript", body: "" }),
    )
    await page.route("https://www.youtube.com/**", (route: any) =>
      route.fulfill({ contentType: "text/html", body: "" }),
    )
    await page.goto(`${origin}/hello-world/`)
    await page.waitForFunction(() => (window as any).___navigate)
    await page.evaluate(() => ((window as any).__notReloaded = true))
    await page.click('#post-body a[href="/other/"]')
    await page.waitForURL(`${origin}/other/`)
    // (a cold dev server or a busy machine can take more than expect.poll's default second)
    await expect.poll(() => page.textContent("h1"), { timeout: 10_000 }).toBe("The Other Post")
    expect(await page.evaluate(() => (window as any).__notReloaded)).toBe(true)
    if (!pageView) return expect(errors).toEqual([])
    // gtag's onRouteUpdate sends the page view after a timeout
    const pageViews = () =>
      page.evaluate(() =>
        ((window as any).dataLayer as IArguments[])
          .map((args) => Array.from(args))
          .filter((args) => args[0] === "event" && args[1] === "page_view")
          .map((args) => (args[2] as { page_path: string }).page_path),
      )
    await expect.poll(pageViews, { timeout: 10_000 }).toContain("/other/")
    expect(errors).toEqual([])
  } finally {
    await browser.close()
  }
}

describe("e2e: gatsby-starter-blog's plugins", () => {
  describe("build", () => {
    beforeAll(() => {
      clean()
      execFileSync(process.execPath, [bin, "build"], { cwd: site, encoding: "utf8", stdio: "pipe" })
    })

    it("creates the post pages from markdown (gatsby-node's createFilePath slugs)", () => {
      expect(read("index.html")).toContain('<a href="/hello-world/">Hello World</a>')
      expect(read("index.html")).toContain('<a href="/other/">The Other Post</a>')
      expect(head("hello-world/index.html")).toContain("<title>Hello World | Remark Blog</title>")
      expect(read("hello-world/index.html")).toContain('<a rel="next" href="/other/">')
    })

    it("writes rss.xml with gatsby-plugin-feed's query and serialize, and links it in <head>", () => {
      const rss = read("rss.xml")
      expect(rss).toMatch(/^<\?xml version="1.0" encoding="UTF-8"\?><rss /)
      expect(rss).toContain("<title><![CDATA[Remark Blog RSS Feed]]></title>")
      const items = [...rss.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1]!)
      // sorted by date, newest first, with the post's HTML as content:encoded
      expect(items.map((i) => i.match(/<title><!\[CDATA\[(.*?)\]\]>/)![1])).toEqual([
        "The Other Post",
        "Hello World",
      ])
      expect(items[1]).toContain("<link>https://example.com/hello-world/</link>")
      expect(items[1]).toContain("<pubDate>Fri, 01 May 2015 22:12:03 GMT</pubDate>")
      expect(items[1]).toContain("<content:encoded>&lt;p&gt;This is my first post")
      expect(head("index.html")).toContain(
        '<link rel="alternate" type="application/rss+xml" title="Remark Blog RSS Feed" href="/rss.xml"/>',
      )
    })

    it("highlights code blocks (gatsby-remark-prismjs) and bundles Prism's theme", () => {
      const body = postBody("hello-world/index.html")
      expect(body).toContain('<div class="gatsby-highlight" data-language="js">')
      expect(body).toContain('<pre class="language-js"><code class="language-js">')
      expect(body).toContain('<span class="token keyword">const</span>')
      const css = fs
        .readdirSync(path.join(site, "public/assets"))
        .filter((f) => f.endsWith(".css"))
        .map((f) => read(`assets/${f}`))
        .join("\n")
      expect(css).toContain(".token.keyword")
    })

    it("adds anchors to headings (gatsby-remark-autolink-headers) with its styles", () => {
      expect(postBody("hello-world/index.html")).toContain(
        '<h2 id="a-heading-with-anchors" style="position:relative;"><a href="#a-heading-with-anchors" aria-label="a heading with anchors permalink" class="anchor before">',
      )
      expect(head("hello-world/index.html")).toContain(".anchor.before")
    })

    it("processes images in markdown (gatsby-remark-images)", () => {
      const body = postBody("hello-world/index.html")
      expect(body).toContain('class="gatsby-resp-image-wrapper"')
      const srcset = body.match(/class="gatsby-resp-image-image"[\s\S]*?srcset="([^"]+)"/)![1]!
      const files = srcset.split(",").map((s) => s.trim().split(" ")[0]!)
      expect(files).toHaveLength(3)
      for (const file of files) {
        expect(file).toMatch(/^\/static\/[0-9a-f]{32}\/[0-9a-f]{5}\/salty-egg\.png$/)
        expect(fs.existsSync(path.join(site, "public", file))).toBe(true)
      }
    })

    it("copies linked files to public (gatsby-remark-copy-linked-files)", () => {
      const href = postBody("hello-world/index.html").match(/<a href="([^"]+notes\.pdf)">/)![1]!
      expect(href).toMatch(/^\/[0-9a-f]{32}\/notes\.pdf$/)
      expect(read(href)).toContain("%PDF-1.4")
    })

    it("wraps iframes (gatsby-remark-responsive-iframe) and typesets quotes (gatsby-remark-smartypants)", () => {
      const body = postBody("hello-world/index.html")
      expect(body).toMatch(
        /<div class="gatsby-resp-iframe-wrapper" style="padding-bottom: 56.25%;[^"]*margin-bottom: 1.0725rem" > <iframe src="https:\/\/www.youtube.com\/embed\/fixture"/,
      )
      expect(body).toContain("“How exciting!” — it’s the best.")
    })

    it("puts the gtag.js script and its config into <head> (gatsby-plugin-google-gtag)", () => {
      const h = head("hello-world/index.html")
      expect(h).toContain(
        '<script async="" src="https://www.googletagmanager.com/gtag/js?id=G-FIXTURE123"></script>',
      )
      expect(h).toContain(`gtag('config', 'G-FIXTURE123', {"send_page_view":false});`)
    })
  })

  describe.skipIf(!chromium)("gatsby serve", () => {
    let child: ChildProcess | undefined
    beforeAll(async () => {
      child = spawn(process.execPath, [bin, "serve", "-p", String(PORT)], {
        cwd: site,
        stdio: "pipe",
      })
      await waitForOutput(child, `localhost:${PORT}`, "serve")
    })
    afterAll(() => stopProcess(child))

    it("navigates client-side on clicks on links in the markdown (gatsby-plugin-catch-links)", () =>
      checkCatchLinks(`http://localhost:${PORT}`, { pageView: true }))
  })

  describe.skipIf(!chromium)("develop", () => {
    let child: ChildProcess | undefined
    beforeAll(async () => {
      clean()
      child = spawn(process.execPath, [bin, "develop", "-p", String(DEV_PORT)], {
        cwd: site,
        stdio: "pipe",
      })
      await waitForOutput(child, "/___graphql", "dev server")
    })
    afterAll(() => stopProcess(child))

    it("leaves the server-rendered markup as React renders it (no Vite URL rewriting)", async () => {
      const html = await (await fetch(`http://localhost:${DEV_PORT}/hello-world/`)).text()
      // gatsby-remark-images' srcset keeps its line breaks, which Vite's transformIndexHtml
      // would replace (a hydration mismatch, which the browser test below catches as an error)
      expect(html).toMatch(/srcset="\/static\/[^"]+salty-egg\.png 158w,\n\/static\//)
      // gatsby-plugin-image's inline module script stays inline
      expect(html).toContain('<script type="module">const t="undefined"!=typeof HTMLImageElement')
    })

    it("navigates client-side on clicks on links in the markdown (gatsby-plugin-catch-links)", () =>
      checkCatchLinks(`http://localhost:${DEV_PORT}`, { pageView: false }))
  })
})
