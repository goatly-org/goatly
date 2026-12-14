import fs from "node:fs"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { chromium, newPage, stopProcess, waitForOutput, freePort } from "./e2e-helpers"

/**
 * Small plugins from npm that many Gatsby sites use, unchanged, in one site
 * (test/fixtures/utility-plugins): gatsby-plugin-layout, gatsby-plugin-nprogress,
 * gatsby-plugin-google-gtag, gatsby-plugin-google-tagmanager, gatsby-plugin-robots-txt,
 * gatsby-plugin-canonical-urls, gatsby-plugin-remove-serviceworker, gatsby-plugin-react-helmet-async
 * (with react-helmet-async 1.x) and gatsby-transformer-yaml/-json. The build part checks the files and
 * the HTML they produce, the browser part (with Playwright) what their gatsby-browser files do on
 * client-side navigation. The develop part covers gatsby-plugin-layout's
 * `require(GATSBY_LAYOUT_COMPONENT_PATH)`, a name its onCreateWebpackConfig defines: converting the
 * CommonJS file for the dev server has to substitute it (see findStaticRequires in
 * src/node/vite/transforms.ts), or the page fails with "require is not defined".
 */

const site = path.resolve(import.meta.dirname, "fixtures/utility-plugins")
const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")
const PORT = await freePort()
const DEV_PORT = await freePort()

const read = (p: string) => fs.readFileSync(path.join(site, "public", p), "utf8")
const head = (page: string) => {
  const html = read(page)
  return html.slice(0, html.indexOf("</head>"))
}
const body = (page: string) => {
  const html = read(page)
  return html.slice(html.indexOf("<body"))
}

function clean() {
  fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
  fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
}

/** a page that doesn't load Google's scripts, and records what the site pushes to `dataLayer` */
async function openPage(browser: any) {
  const { page, errors } = await newPage(browser)
  await page.route(/googletagmanager\.com/, (route: any) => route.abort())
  // aborted third-party scripts are no errors of the site
  const siteErrors = () => errors.filter((e) => !e.includes("net::ERR_FAILED"))
  return { page, siteErrors }
}

/** the events in `dataLayer`: gtag() pushes its `arguments`, GTM plain objects */
const dataLayer = (page: any) =>
  page.evaluate(() =>
    ((window as any).dataLayer as any[]).map((e) =>
      e && typeof e === "object" && "length" in e ? Array.from(e) : e,
    ),
  )

describe("e2e: utility plugins", () => {
  beforeAll(() => {
    clean()
    execFileSync(process.execPath, [bin, "build"], { cwd: site, stdio: "pipe" })
  })

  describe("build", () => {
    it("wraps every page in the layout of gatsby-plugin-layout", () => {
      expect(body("index.html")).toContain('<div id="layout" data-path="/"><nav>')
      expect(body("about/index.html")).toContain('<div id="layout" data-path="/about/"><nav>')
      expect(body("about/index.html")).toContain("<h1>About</h1>")
    })

    it("renders the data of gatsby-transformer-yaml and gatsby-transformer-json", () => {
      const html = body("index.html")
      expect(html).toMatch(/<li>Ada Lovelace(<!-- -->)? \((<!-- -->)?Analyst/)
      expect(html).toMatch(/<li>Grace Hopper(<!-- -->)? \((<!-- -->)?Admiral/)
      expect(html).toContain('<a href="https://www.gatsbyjs.com">Gatsby</a>')
      expect(html).toContain('<a href="https://vite.dev">Vite</a>')
    })

    it("puts the snippets of gatsby-plugin-google-gtag into <head>", () => {
      const h = head("index.html")
      expect(h).toContain(
        '<script async="" src="https://www.googletagmanager.com/gtag/js?id=G-TESTID123"></script>',
      )
      expect(h).toContain('<link rel="preconnect" href="https://www.googletagmanager.com"/>')
      expect(h).toContain(`gtag('config', 'G-TESTID123', {"send_page_view":false});`)
    })

    it("puts the snippets of gatsby-plugin-google-tagmanager into <head> and <body>", () => {
      expect(head("index.html")).toContain("'dataLayer', 'GTM-TEST123');</script>")
      // the <noscript> iframe is the first element of <body>
      expect(body("index.html")).toMatch(
        /^<body><noscript><iframe src="https:\/\/www\.googletagmanager\.com\/ns\.html\?id=GTM-TEST123"/,
      )
    })

    it("adds the canonical link of gatsby-plugin-canonical-urls", () => {
      expect(head("index.html")).toContain('<link rel="canonical" href="https://www.example.com/"')
      expect(head("about/index.html")).toContain(
        '<link rel="canonical" href="https://www.example.com/about/"',
      )
    })

    it("puts the tags of each page's <Helmet> into <head> (gatsby-plugin-react-helmet-async)", () => {
      expect(head("index.html")).toContain('<title data-rh="true">Home from Helmet</title>')
      expect(head("index.html")).toContain(
        '<meta data-rh="true" name="description" content="Set with react-helmet-async"/>',
      )
      // no state of the previous page leaks into the next one
      expect(head("about/index.html")).toContain('<title data-rh="true">About from Helmet</title>')
      expect(head("about/index.html")).not.toContain('name="description"')
    })

    it("writes robots.txt with the sitemap and host of gatsby-plugin-robots-txt", () => {
      expect(read("robots.txt").trimEnd().split(/\r?\n/)).toEqual([
        "User-agent: *",
        "Allow: /",
        "Disallow: /private/",
        "Sitemap: https://www.example.com/sitemap-index.xml",
        "Host: https://www.example.com",
      ])
    })

    it("writes the self-removing sw.js of gatsby-plugin-remove-serviceworker", () => {
      const sw = read("sw.js")
      expect(sw).toContain("self.skipWaiting()")
      expect(sw).toContain("self.registration.unregister()")
    })
  })

  describe.skipIf(!chromium)("in the browser", () => {
    let server: ChildProcess | undefined
    let browser: any
    beforeAll(async () => {
      server = spawn(process.execPath, [bin, "serve", "-p", String(PORT), "-H", "127.0.0.1"], {
        cwd: site,
        stdio: "pipe",
      })
      await waitForOutput(server, "You can now view", "serve")
      browser = await chromium.launch()
    })
    afterAll(async () => {
      await browser?.close()
      await stopProcess(server)
    })

    it("keeps the layout mounted, updates the Helmet title and sends page views", async () => {
      const { page, siteErrors } = await openPage(browser)
      await page.goto(`http://127.0.0.1:${PORT}/`)
      await page.waitForFunction(() => (window as any).___navigate)
      // a property of the layout's DOM node survives only if React keeps the layout mounted
      await page.evaluate(() => ((document.getElementById("layout") as any).__kept = true))
      // the styles that gatsby-plugin-nprogress injects in onClientEntry
      expect(await page.evaluate(() => !!document.getElementById("nprogress-styles"))).toBe(true)

      await page.click("#to-about")
      await page.waitForURL("**/about/")
      await page.waitForSelector("text=About", { state: "attached" })
      await expect.poll(() => page.title()).toBe("About from Helmet")
      expect(await page.evaluate(() => (document.getElementById("layout") as any).__kept)).toBe(
        true,
      )
      expect(await page.getAttribute("#layout", "data-path")).toBe("/about/")

      // gatsby-plugin-google-gtag's onRouteUpdate sends page views (after two frames), GTM's
      // pushes its route change event (after 50ms)
      await expect
        .poll(async () => (await dataLayer(page)).map((e: any) => JSON.stringify(e)))
        .toEqual(
          expect.arrayContaining([
            JSON.stringify(["event", "page_view", { page_path: "/about/" }]),
            JSON.stringify({ event: "gatsby-route-change" }),
          ]),
        )
      expect(siteErrors()).toEqual([])
    })

    it("shows the progress bar of gatsby-plugin-nprogress while a navigation is slow", async () => {
      const { page, siteErrors } = await openPage(browser)
      await page.goto(`http://127.0.0.1:${PORT}/about/`)
      await page.waitForFunction(() => (window as any).___navigate)
      // onRouteUpdateDelayed runs when loading the next page takes longer than a second
      let release!: () => void
      const released = new Promise<void>((resolve) => (release = resolve))
      await page.route("**/page-data/index/page-data.json", async (route: any) => {
        await released
        await route.continue()
      })
      await page.click("#to-home")
      await page.waitForSelector("#nprogress .bar", { state: "attached", timeout: 10_000 })
      release()
      await page.waitForSelector("#authors", { state: "attached" })
      // onRouteUpdate ends it
      await page.waitForSelector("#nprogress", { state: "detached", timeout: 10_000 })
      expect(siteErrors()).toEqual([])
    })
  })

  describe.skipIf(!chromium)("develop", () => {
    let child: ChildProcess | undefined
    let browser: any
    beforeAll(async () => {
      child = spawn(process.execPath, [bin, "develop", "-p", String(DEV_PORT)], {
        cwd: site,
        stdio: "pipe",
      })
      await waitForOutput(child, "/___graphql", "dev server")
      browser = await chromium.launch()
    })
    afterAll(async () => {
      await browser?.close()
      await stopProcess(child)
    })

    it("renders the layout, the data and the Helmet title", async () => {
      const { page, siteErrors } = await openPage(browser)
      await page.goto(`http://localhost:${DEV_PORT}/`)
      await page.waitForSelector("#authors li", { state: "attached" })
      expect(await page.getAttribute("#layout", "data-path")).toBe("/")
      await expect.poll(() => page.title()).toBe("Home from Helmet")
      await page.click("#to-about")
      await page.waitForURL("**/about/")
      await expect.poll(() => page.title()).toBe("About from Helmet")
      expect(await page.getAttribute("#layout", "data-path")).toBe("/about/")
      expect(siteErrors()).toEqual([])
    })
  })
})
