import fs from "node:fs"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { execFile } from "./exec"
import {
  bin,
  chromium,
  freePort,
  newPage,
  removeSite,
  startDevelop,
  stopProcess,
  waitForOutput,
} from "./e2e-helpers"
import {
  readPartitionedHtmlState,
  readPartitionedQueryState,
  writePartitionedHtmlState,
} from "../src/node/build/partitioned-state"

const site = path.resolve(import.meta.dirname, "fixtures/kitchen-sink")
const read = (p: string) => fs.readFileSync(path.join(site, "public", p), "utf8")

/** HTML and page-data of all pages */
function builtPages() {
  const files: Record<string, string> = {}
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.(html|json)$/.test(entry.name))
        files[path.relative(path.join(site, "public"), full)] = fs.readFileSync(full, "utf8")
    }
  }
  walk(path.join(site, "public"))
  return files
}
/** the pages of the first build (a clean one, with the default store), which later ones change */
let firstBuild: Record<string, string>

/** runs `develop` until it is ready, then stops it like Ctrl+C (it persists its nodes) */
async function developSession(port: number, env: Record<string, string> = {}) {
  const child = await startDevelop(site, { port, env: { ...process.env, ...env } })
  await stopProcess(child)
  return child.exitCode
}

// (for every test of the file, also when a filter leaves the first ones out)
beforeAll(() => {
  fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
  fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
  // left over from an earlier run (e.g. an older plugin version): conflicts with the fragment
  // the local plugin writes, unless .cache/fragments is emptied first – as Gatsby does
  fs.mkdirSync(path.join(site, ".cache/fragments"), { recursive: true })
  fs.writeFileSync(
    path.join(site, ".cache/fragments/stale.js"),
    'import { graphql } from "gatsby"\nexport const f = graphql`fragment ProductPrice on Product { name }`\n',
  )
  execFileSync(process.execPath, [bin, "build", "--prefix-paths"], {
    cwd: site,
    stdio: "pipe",
    env: { ...process.env, GOATLY_SILENT: "1" },
  })
  firstBuild = builtPages()
})

describe("e2e: kitchen sink (local TS plugin, collection routes, pathPrefix, trailingSlash never)", () => {
  it("leaves the generator meta tag out with generatorMeta: false", () => {
    expect(read("index.html")).not.toContain('<meta name="generator"')
  })

  it("sources nodes from a local TypeScript plugin with validated options and type builders", () => {
    const html = read("index.html")
    expect(html).toContain("Product 3")
    expect(html).toContain("$30")
    // sorted by price DESC
    expect(html.indexOf("Product 3")).toBeLessThan(html.indexOf("Product 1"))
  })

  it("extracts fragments plugins write to .cache/fragments, and only this run's", () => {
    // ProductPrice comes from .cache/fragments/product-fragments.js
    expect(read("products/product-2/index.html")).toContain('data-testid="price">$20<')
    expect(fs.readdirSync(path.join(site, ".cache/fragments"))).toEqual(["product-fragments.js"])
  })

  it("creates collection route pages and gatsbyPath links (trailingSlash: never, pathPrefix)", () => {
    const html = read("products/product-2/index.html")
    expect(html).toContain("<h1>Product 2</h1>")
    expect(html).toContain('data-testid="param">product-2<')
    expect(read("index.html")).toContain('href="/prefix/products/product-1"')
  })

  it("writes page-data in Gatsby's format (without slices)", () => {
    expect(read("index.html")).toMatch(
      /<header data-testid="header">Hello from a header(<!-- -->)? (<!-- -->)?\(index\)<\/header>/,
    )
    const pageData = JSON.parse(read("page-data/products/product-1/page-data.json"))
    expect(Object.keys(pageData).sort()).toEqual([
      "componentChunkName",
      "path",
      "result",
      "slicesMap",
      "staticQueryHashes",
    ])
    expect(pageData.slicesMap).toEqual({})
    expect(fs.existsSync(path.join(site, "public/slice-data"))).toBe(false)
  })

  it("applies the path prefix to assets, page data and withPrefix", () => {
    const html = read("about/index.html")
    expect(html).toMatch(/src="\/prefix\/assets\/app-[^"]+\.js"/)
    expect(html).toContain('href="/prefix/page-data/about/page-data.json"')
    expect(html).toContain('data-prefixed="/prefix/x"')
  })

  it("records redirects with the path prefix", () => {
    const redirects = JSON.parse(fs.readFileSync(path.join(site, ".cache/redirects.json"), "utf8"))
    expect(redirects.find((r: any) => r.fromPath === "/prefix/old")).toMatchObject({
      fromPath: "/prefix/old",
      toPath: "/prefix/about",
      redirectInBrowser: true,
    })
  })

  it("does not server-render Script components (they run after hydration)", () => {
    const html = read("scripts/index.html")
    expect(html).toContain('<p id="post-hydrate-target">pending</p>')
    expect(html).not.toContain("ks-post-hydrate")
    expect(html).not.toContain("ks-off-main-thread")
    expect(html).not.toContain("partytown")
    expect(fs.existsSync(path.join(site, "public/ks-script.js"))).toBe(true)
  })
})

describe.skipIf(!chromium)("e2e: kitchen sink in the browser (goatly serve)", () => {
  let server: ChildProcess
  let browser: any
  let port: number
  const url = (p: string) => `http://127.0.0.1:${port}/prefix${p}`

  beforeAll(async () => {
    port = await freePort()
    server = spawn(
      process.execPath,
      [bin, "serve", "--prefix-paths", "-p", String(port), "-H", "127.0.0.1"],
      {
        cwd: site,
        stdio: "pipe",
      },
    )
    await waitForOutput(server, "You can now view", "serve")
    browser = await chromium.launch()
  })
  afterAll(async () => {
    await browser?.close()
    // (the incremental builds below rewrite public/, which it serves)
    await stopProcess(server)
  })

  it('prefetches visible links, and links with prefetch="intent" on hover, focus and press only', async () => {
    const { page, errors } = await newPage(browser)
    const pageData: string[] = []
    page.on("request", (r: any) => {
      const m = /\/prefix\/page-data\/(.*)\/page-data\.json$/.exec(r.url())
      if (m) pageData.push(m[1])
    })
    await page.goto(url("/about"))
    await page.waitForFunction(() => (window as any).___navigate)
    // visible: prefetched after a pause, when the browser is idle
    await expect.poll(() => pageData, { timeout: 10_000 }).toContain("scripts")

    // passing over a link does not load its page, staying on it does
    await page.evaluate(() => {
      const link = document.getElementById("to-hover")!
      const init = { bubbles: true, relatedTarget: document.body }
      link.dispatchEvent(new MouseEvent("mouseover", init))
      link.dispatchEvent(new MouseEvent("mouseout", init))
    })
    await page.waitForTimeout(300)
    expect(pageData).not.toContain("products/product-2")
    await page.hover("#to-hover")
    await expect.poll(() => pageData).toContain("products/product-2")

    await page.focus("#to-focus")
    await expect.poll(() => pageData).toContain("index")

    await page.dispatchEvent("#to-press", "pointerdown")
    await expect.poll(() => pageData).toContain("products/product-1")

    // prefetch={false}: not on hover or focus either
    await page.hover("#to-never")
    await page.focus("#to-never")
    await page.waitForTimeout(300)
    expect(pageData).not.toContain("products/product-3")
    expect(pageData.filter((p) => p === "scripts")).toHaveLength(1)
    expect(errors).toEqual([])
    await page.close()
  })

  it("runs Script components after hydration (off-main-thread on the main thread)", async () => {
    const { page, errors } = await newPage(browser)
    await page.goto(url("/scripts"))
    await expect.poll(() => page.textContent("#post-hydrate-target")).toBe("post-hydrate ran")
    await expect.poll(() => page.textContent("#idle-target")).toBe("idle ran")
    await expect
      .poll(() => page.textContent("#off-main-thread-target"))
      .toBe("off-main-thread ran on the main thread")
    await expect.poll(() => page.textContent("#src-loaded")).toBe("loaded")
    expect(await page.evaluate(() => (window as any).__ksSrcRuns)).toBe(1)
    expect(await page.$$("script[type='text/partytown']")).toHaveLength(0)
    // injected like gatsby-script, with the strategy as data attribute
    expect(await page.getAttribute("#ks-post-hydrate", "data-strategy")).toBe("post-hydrate")
    expect(await page.getAttribute("#ks-idle", "data-strategy")).toBe("idle")
    expect(errors).toEqual([])
    await page.close()
  })

  it("runs each script once per session across client-side navigation", async () => {
    const { page, errors } = await newPage(browser)
    await page.goto(url("/about"))
    await page.waitForFunction(() => (window as any).__initialClientRender === true)
    await page.evaluate(() => ((window as any).__noReload = true))
    await page.click("#to-scripts")
    await expect.poll(() => page.textContent("#post-hydrate-target")).toBe("post-hydrate ran")
    await expect.poll(() => page.textContent("#idle-target")).toBe("idle ran")
    await expect.poll(() => page.textContent("#src-loaded")).toBe("loaded")
    await page.click("#to-about")
    await page.waitForSelector("#to-scripts")
    await page.click("#to-scripts")
    // the src script's onLoad gets the cached load event, scripts do not run again
    await expect.poll(() => page.textContent("#src-loaded")).toBe("loaded")
    expect(await page.textContent("#post-hydrate-target")).toBe("pending")
    expect(await page.evaluate(() => (window as any).__ksInlineRuns)).toBe(1)
    expect(await page.evaluate(() => (window as any).__ksSrcRuns)).toBe(1)
    // inline scripts without id run on every mount
    expect(await page.evaluate(() => (window as any).__ksAnonRuns)).toBe(2)
    // the elements of the first visit were removed when the page unmounted
    expect(await page.$$("#ks-post-hydrate")).toHaveLength(0)
    expect(await page.evaluate(() => (window as any).__noReload)).toBe(true)
    expect(errors).toEqual([])
    await page.close()
  })

  it("remounts a template shared by pages, and runs the route update APIs for the first page", async () => {
    const { page, errors } = await newPage(browser)
    await page.goto(url("/products/product-1"))
    await page.waitForFunction(() => (window as any).__initialClientRender === true)
    // like Gatsby: the first page is a route update (onPreRouteUpdate and onRouteUpdate) without a
    // previous location, before onInitialClientRender
    const first = [
      {
        api: "onPreRouteUpdate",
        to: "/prefix/products/product-1",
        from: null,
        initialRendered: false,
      },
      {
        api: "onRouteUpdate",
        to: "/prefix/products/product-1",
        from: null,
        initialRendered: false,
      },
    ]
    expect(await page.evaluate(() => (window as any).__ksRouteUpdates)).toEqual(first)
    await page.evaluate(() => ((window as any).__noReload = true))
    await page.click("#to-other-product")
    await expect.poll(() => page.textContent("h1")).toBe("Product 2")
    // a new instance of the page component: no state of product 1
    expect(await page.textContent("#first-name")).toBe("Product 2")
    expect(await page.evaluate(() => (window as any).__ksProductMounts)).toEqual([
      "Product 1",
      "Product 2",
    ])
    const navigation = { from: "/prefix/products/product-1", initialRendered: true }
    expect(await page.evaluate(() => (window as any).__ksRouteUpdates)).toEqual([
      ...first,
      { api: "onPreRouteUpdate", to: "/prefix/products/product-2", ...navigation },
      { api: "onRouteUpdate", to: "/prefix/products/product-2", ...navigation },
    ])
    expect(await page.evaluate(() => (window as any).__noReload)).toBe(true)
    expect(errors).toEqual([])
    await page.close()
  })

  it("runs no view transitions by default, only for a navigation that asks for one", async () => {
    const { page, errors } = await newPage(browser)
    await page.addInitScript(() => {
      const w = window as any
      const start = document.startViewTransition.bind(document)
      w.__viewTransitions = []
      document.startViewTransition = ((arg: any) => {
        const transition = start(arg)
        w.__viewTransitions.push(Array.from(transition.types))
        return transition
      }) as typeof document.startViewTransition
    })
    const transitions = () => page.evaluate(() => (window as any).__viewTransitions)
    await page.goto(url("/about"))
    await page.waitForFunction(() => (window as any).__initialClientRender === true)
    await page.evaluate(() => ((window as any).__noReload = true))
    await page.click("#to-scripts")
    await page.waitForSelector("#to-about")
    await page.goBack()
    await page.waitForSelector("#to-scripts")
    expect(await transitions()).toEqual([])
    // (gatsby-config's viewTransitions is off)
    await page.evaluate(() =>
      (window as any).___navigate("/prefix/scripts", { viewTransition: { types: ["fade"] } }),
    )
    await page.waitForSelector("#to-about")
    await expect.poll(transitions).toEqual([["fade", "forward"]])
    expect(await page.textContent("h1")).toBe("Scripts")
    expect(await page.evaluate(() => (window as any).__noReload)).toBe(true)
    expect(errors).toEqual([])
    await page.close()
  })

  it("asks shouldUpdateScroll before restoring the scroll position on the initial render", async () => {
    const { page, errors } = await newPage(browser)
    const scrollY = () => page.evaluate(() => Math.round(window.scrollY))
    const calls = () => page.evaluate(() => (window as any).__ksScrollCalls ?? [])
    const decide = (decision: string | null) =>
      page.evaluate((d: string | null) => {
        if (d === null) sessionStorage.removeItem("ks-scroll-decision")
        else sessionStorage.setItem("ks-scroll-decision", d)
      }, decision)
    const hydrated = () =>
      page.waitForFunction(() => (window as any).__initialClientRender === true)
    await page.goto(url("/about"))
    await hydrated()
    // nothing to scroll to on the first visit: plugins are not asked (like Gatsby)
    expect(await calls()).toEqual([])
    await page.evaluate(() => window.scrollTo(0, 1500))
    await expect
      .poll(() => page.evaluate(() => sessionStorage.getItem("@@scroll|/prefix/about|initial")))
      .toBe("[0,1500]")
    const afterReload = [{ to: "/prefix/about", from: null }]

    // false: the saved position is not restored
    await decide("false")
    await page.reload()
    await hydrated()
    await expect.poll(calls).toEqual(afterReload)
    expect(await scrollY()).toBe(0)

    // no decision: the default behaviour restores it
    await decide(null)
    await page.reload()
    await hydrated()
    await expect.poll(calls).toEqual(afterReload)
    await expect.poll(scrollY).toBe(1500)
    // client-side navigation passes the previous location
    await page.evaluate(() => document.getElementById("to-scripts")!.click())
    await page.waitForSelector("#to-about")
    expect(await calls()).toEqual([
      ...afterReload,
      { to: "/prefix/scripts", from: "/prefix/about" },
    ])

    // a position: scrolls there instead
    await page.goBack()
    await page.waitForSelector("#to-scripts")
    await decide("[0, 700]")
    await page.reload()
    await hydrated()
    await expect.poll(calls).toEqual(afterReload)
    await expect.poll(scrollY).toBe(700)

    // an element id: scrolls to it instead of the hash target
    await decide('"greeting"')
    await page.goto(url("/scripts")) // (a new document: not a hash change on the same page)
    await page.goto(url("/about#about-bottom"))
    await hydrated()
    await expect.poll(calls).toEqual([{ to: "/prefix/about#about-bottom", from: null }])
    await expect.poll(scrollY).toBeLessThan(200)
    expect(errors).toEqual([])
    await page.close()
  })

  it("renders the latest location when an earlier one's page loads slower (back, then forward)", async () => {
    const { page, errors } = await newPage(browser)
    await page.goto(url("/about"))
    await page.waitForFunction(() => (window as any).__initialClientRender === true)
    await page.click("#to-scripts")
    await page.waitForSelector("#to-about")
    // a new document on /scripts: the about page is not loaded, and its data comes late
    let released = false
    await page.route("**/page-data/about/page-data.json", async (route: any) => {
      await new Promise((resolve) => setTimeout(resolve, 1500))
      released = true
      await route.continue()
    })
    await page.reload()
    await page.waitForFunction(() => (window as any).__initialClientRender === true)
    await page.evaluate(() => ((window as any).__noReload = true))
    // back to /about (its page loads), then forward to /scripts (on screen) before it has
    await page.evaluate(() => history.back())
    await page.waitForURL(url("/about"))
    await page.evaluate(() => history.forward())
    await page.waitForURL(url("/scripts"))
    await expect.poll(() => released, { timeout: 5000 }).toBe(true)
    await page.waitForTimeout(300)
    expect(await page.textContent("h1")).toBe("Scripts")
    expect(page.url()).toBe(url("/scripts"))
    expect(await page.evaluate(() => (window as any).__noReload)).toBe(true)
    expect(errors).toEqual([])
    await page.close()
  })

  it("handles links to a fragment of the page like Gatsby (route updates, scroll, focus)", async () => {
    const { page, errors } = await newPage(browser)
    await page.setViewportSize({ width: 800, height: 600 })
    const scrollY = () => page.evaluate(() => Math.round(window.scrollY))
    const routeUpdates = () =>
      page.evaluate(() =>
        ((window as any).__ksRouteUpdates ?? [])
          .filter((r: any) => r.api === "onRouteUpdate")
          .map((r: any) => `${r.from} -> ${r.to}`),
      )
    const focused = () => page.evaluate(() => document.activeElement?.id ?? "")
    await page.goto(url("/about"))
    await page.waitForFunction(() => (window as any).__initialClientRender === true)
    await page.evaluate(() => ((window as any).__noReload = true))
    await page.evaluate(() => window.scrollTo(0, 500))
    await expect
      .poll(() => page.evaluate(() => sessionStorage.getItem("@@scroll|/prefix/about|initial")))
      .toBe("[0,500]")
    // the browser creates the entry (without state: its key is "initial" too) and scrolls
    await page.evaluate(() => document.getElementById("to-bottom")!.click())
    await page.waitForURL(url("/about#about-bottom"))
    await expect
      .poll(routeUpdates)
      .toEqual(["null -> /prefix/about", "/prefix/about -> /prefix/about"])
    await expect.poll(scrollY).toBeGreaterThan(3000)
    // (the focus stays where the browser put it: no skip link breaks)
    expect(await focused()).not.toBe("gatsby-focus-wrapper")
    // back: the position on the first entry, not the fragment's
    await page.evaluate(() => history.back())
    await page.waitForURL(url("/about"))
    await expect.poll(routeUpdates).toHaveLength(3)
    await expect.poll(scrollY).toBe(500)
    // forward: the fragment's position again
    await page.evaluate(() => history.forward())
    await page.waitForURL(url("/about#about-bottom"))
    await expect.poll(routeUpdates).toHaveLength(4)
    await expect.poll(scrollY).toBeGreaterThan(3000)
    expect(await focused()).not.toBe("gatsby-focus-wrapper")
    expect(await page.evaluate(() => (window as any).__noReload)).toBe(true)
    expect(errors).toEqual([])
    await page.close()
  })
})

describe("e2e: kitchen sink incremental builds", () => {
  const buildSite = (env: Record<string, string> = {}) =>
    execFile(process.execPath, [bin, "build", "--prefix-paths"], {
      cwd: site,
      env: { ...process.env, GOATLY_SILENT: "", CI: "1", ...env },
    })
  // (the line a step printed when it ended – not its progress lines on slow machines)
  const line = (out: string, re: RegExp) =>
    out.split("\n").find((l) => re.test(l) && !l.includes(" - running for ")) ?? ""
  const queriesRun = (out: string) => {
    const sequential = /run page queries - [\d.]+s - (\d+)\//.exec(out)
    if (sequential) return Number(sequential[1])
    return Number(/(\d+) queries/.exec(line(out, /run page queries and build static HTML/))?.[1])
  }
  const htmlUnchanged = (out: string) =>
    Number(/(\d+) unchanged/.exec(line(out, /static HTML/))?.[1] ?? 0)
  const pageData = (p: string) => JSON.parse(read(`page-data/${p}/page-data.json`)).result.data

  it("runs no queries and renders nothing when nothing changed", () => {
    const out = buildSite()
    expect(queriesRun(out)).toBe(0)
    expect(htmlUnchanged(out)).toBe(6)
    // (the schema is the same with the previous build's inference results: no query re-runs)
    expect(fs.existsSync(path.join(site, ".cache/data/inference-state.v8"))).toBe(true)
  })

  it("re-runs only the queries depending on changed nodes", () => {
    const out = buildSite({ KS_PRODUCT_2_PRICE_BUMP: "5" })
    // the product-2 page (depends on its node) and the index (depends on all Product nodes)
    expect(queriesRun(out)).toBe(2)
    expect(htmlUnchanged(out)).toBe(4)
    expect(read("products/product-2/index.html")).toContain("$25")
    expect(read("index.html")).toContain("$25")
    expect(pageData("products/product-2").product.priceLabel).toBe("$25")
    expect(pageData("products/product-1").product.priceLabel).toBe("$10")
    const back = buildSite()
    expect(queriesRun(back)).toBe(2)
    expect(read("products/product-2/index.html")).toContain("$20")
    expect(pageData("products/product-2").product.priceLabel).toBe("$20")
  })

  it("does not restore files deleted from public/ by hand (like Gatsby)", () => {
    // (the build's record of its outputs is trusted: public/ is not checked page by page)
    fs.rmSync(path.join(site, "public/about/index.html"))
    fs.rmSync(path.join(site, "public/products/product-1/index.html"))
    fs.rmSync(path.join(site, "public/page-data/products/product-3"), { recursive: true })
    const out = buildSite()
    expect(queriesRun(out)).toBe(0)
    expect(htmlUnchanged(out)).toBe(6)
    expect(fs.existsSync(path.join(site, "public/about/index.html"))).toBe(false)
    expect(fs.existsSync(path.join(site, "public/products/product-1/index.html"))).toBe(false)
    expect(fs.existsSync(path.join(site, "public/page-data/products/product-3"))).toBe(false)
  })

  it("runs the query of a page whose page-data has no result when every page is rendered again", () => {
    const aboutFile = path.join(site, "src/pages/about.tsx")
    const about = fs.readFileSync(aboutFile, "utf8")
    // (there when the pages are classified, but without a result for the renderer to read)
    fs.writeFileSync(path.join(site, "public/page-data/products/product-1/page-data.json"), "{}")
    // a code change: every page is rendered again, from the page-data of unchanged queries
    fs.writeFileSync(aboutFile, about.replace(">About</h1>", ">About us</h1>"))
    try {
      const out = buildSite()
      expect(htmlUnchanged(out)).toBe(0)
      expect(read("about/index.html")).toContain("About us</h1>")
      expect(read("products/product-1/index.html")).toContain("<h1>Product 1</h1>")
      expect(pageData("products/product-1").product.priceLabel).toBe("$10")
      expect(pageData("products/product-2").product.priceLabel).toBe("$20")
    } finally {
      fs.writeFileSync(aboutFile, about)
    }
    buildSite()
    expect(read("about/index.html")).toContain(">About</h1>")
  })

  it("does not trust the output of a failed build", () => {
    const product1 = read("page-data/products/product-1/page-data.json")
    const product1File = path.join(site, "public/page-data/products/product-1/page-data.json")
    fs.utimesSync(product1File, 946684800, 946684800)
    // (deleted by the previous test already: not restored while nothing changed)
    fs.rmSync(path.join(site, "public/products/product-1/index.html"), { force: true })
    fs.rmSync(path.join(site, "public/page-data/products/product-3"), {
      recursive: true,
      force: true,
    })
    // a stale record for the about page: the failing build has to render it
    const stateDir = path.join(site, ".cache/html-state")
    const before = readPartitionedHtmlState(stateDir)!
    expect(before.pages["/about"]).toBeDefined()
    writePartitionedHtmlState(stateDir, { ...before, pages: { ...before.pages, "/about": "x" } })
    // the failing build writes pages before it fails
    expect(() => buildSite({ KS_FAIL_ABOUT: "1", KS_PRODUCT_2_PRICE_BUMP: "3" })).toThrow()
    expect(readPartitionedHtmlState(stateDir)!.ssrHash).toBe("")
    // back to the previous input: every page is rendered again, the changed query runs again
    const out = buildSite()
    expect(htmlUnchanged(out)).toBe(0)
    expect(queriesRun(out)).toBeGreaterThanOrEqual(1)
    expect(read("products/product-2/index.html")).toContain("$20")
    expect(read("about/index.html")).toContain("About</h1>")
    // rendered from the result its page-data holds (written with it again: left as it is)
    expect(read("products/product-1/index.html")).toContain("<h1>Product 1</h1>")
    expect(read("page-data/products/product-1/page-data.json")).toBe(product1)
    expect(fs.statSync(product1File).mtimeMs).toBe(946684800000)
    // product-3 lost its page-data, the result it would be rendered from: its query runs again
    expect(pageData("products/product-3").product.priceLabel).toBe("$30")
    expect(read("products/product-3/index.html")).toContain("<h1>Product 3</h1>")
    // also when query workers render the pages (they write them as soon as their queries ran)
    const parallel = {
      GOATLY_PARALLEL_QUERY_THRESHOLD: "1",
      GOATLY_RENDER_WORKERS: "2",
    }
    // (a stale record again: deleting about/index.html would not make it render)
    const current = readPartitionedHtmlState(stateDir)!
    writePartitionedHtmlState(stateDir, { ...current, pages: { ...current.pages, "/about": "x" } })
    let failedOut: string | undefined
    try {
      buildSite({ ...parallel, KS_FAIL_ABOUT: "1", KS_PRODUCT_2_PRICE_BUMP: "3" })
    } catch (e) {
      const { stdout, stderr } = e as { stdout?: string; stderr?: string }
      failedOut = `${stdout}${stderr}`
    }
    expect(failedOut).toContain("run page queries and build static HTML")
    expect(readPartitionedHtmlState(stateDir)!.ssrHash).toBe("")
    expect(htmlUnchanged(buildSite())).toBe(0)
  })

  it("works the same with parallel query running", () => {
    const parallel = {
      GOATLY_PARALLEL_QUERY_THRESHOLD: "1",
      GOATLY_RENDER_WORKERS: "2",
    }
    const out = buildSite({ ...parallel, KS_PRODUCT_2_PRICE_BUMP: "7" })
    expect(out).toContain("run page queries and build static HTML")
    expect(queriesRun(out)).toBe(2)
    expect(htmlUnchanged(out)).toBe(4)
    // the pipelined step's timing breakdown, below its line: each part with its bar on the step's
    // timeline (HTML rendering can overlap the queries)
    // eslint-disable-next-line no-control-regex -- ANSI color codes
    const plain = out.replace(/\x1b\[[0-9;]*m/g, "")
    const bar = "[█-]{20} "
    // (where the workers' time went, when it was not the work: a slow or busy machine)
    const where = "(?:, [\\d.]+s of it (?:collecting garbage|on a CPU))*"
    expect(plain).toMatch(
      new RegExp(`^ {8}├─ ${bar}persist data for the query workers - [\\d.]+s \\(\\d+%\\)$`, "m"),
    )
    expect(plain).toMatch(
      new RegExp(`^ {8}[├└]─ ${bar}start query workers - [\\d.]+s \\(\\d+%\\) - 2 workers$`, "m"),
    )
    expect(plain).toMatch(
      new RegExp(
        `^ {8}[├└]─ ${bar}run page queries - [\\d.]+s \\(\\d+%\\) - 2 queries, (?:[\\d.]+/s, )?workers busy [\\d.]+s in total${where}$`,
        "m",
      ),
    )
    expect(plain).toMatch(
      new RegExp(
        `^ {8}├─ ${bar}build static HTML for pages - [\\d.]+s \\(\\d+%\\) - 2 pages, (?:[\\d.]+/s, )?4 unchanged.*, workers busy [\\d.]+s in total${where}$`,
        "m",
      ),
    )
    // the page-data.json files, written between the pages: over the same time as the HTML (some
    // in the background while a thread renders on, depending on the timing)
    expect(plain).toMatch(
      new RegExp(
        `^ {8}└─ ${bar}write page-data\\.json files - [\\d.]+s \\(\\d+%\\) - 2 files, (?:\\d+ in the background, )?workers busy [\\d.]+s in total${where}$`,
        "m",
      ),
    )
    // …and in the build's breakdown: one row, with the threads' CPU time of each
    expect(plain).toMatch(
      /^ {8}├─ run page queries and build static HTML +[\d.]+s .*[█-]{40} {2}(?:CPU|busy): queries [\d.]+s, HTML [\d.]+s, page-data\.json [\d.]+s$/m,
    )
    expect(plain).not.toMatch(/^ {8}├─ build static HTML /m)
    // no part takes longer than the step
    const step = Number(/run page queries and build static HTML - ([\d.]+)s/.exec(plain)![1])
    const parts = [...plain.matchAll(/^ {8}[├└]─ [█-]+ [^-\n]* - ([\d.]+)s/gm)].map((m) =>
      Number(m[1]),
    )
    expect(parts.length).toBeGreaterThanOrEqual(4)
    for (const part of parts) expect(part).toBeLessThanOrEqual(step + 0.01)
    expect(read("index.html")).toContain("$27")
    const again = buildSite({ ...parallel, KS_PRODUCT_2_PRICE_BUMP: "7" })
    // no queries: the parallel path is not even used
    expect(queriesRun(again)).toBe(0)
    expect(htmlUnchanged(again)).toBe(6)
    const state = readPartitionedQueryState(path.join(site, ".cache/data/query-state"))!
    expect(state.pages["/"].c).toEqual(["Product"])
    expect(state.pages["/products/product-2"].n).toHaveLength(1)
  })

  it("builds everything again when public/ was deleted", () => {
    fs.rmSync(path.join(site, "public"), { recursive: true })
    const out = buildSite()
    expect(htmlUnchanged(out)).toBe(0)
    expect(queriesRun(out)).toBeGreaterThanOrEqual(5)
    expect(read("about/index.html")).toContain("About</h1>")
    expect(read("products/product-2/index.html")).toContain("$20")
    expect(pageData("products/product-1").product.priceLabel).toBe("$10")
  })

  it("does not trust nodes changed by a develop session", async () => {
    buildSite()
    // develop sources a changed price and persists its nodes when it stops
    expect(await developSession(await freePort(), { KS_PRODUCT_2_PRICE_BUMP: "9" })).toBe(0)
    // the build creates the same nodes again: unchanged for the restored store, but not for the
    // previous build's query results
    const out = buildSite({ KS_PRODUCT_2_PRICE_BUMP: "9" })
    expect(queriesRun(out)).toBe(2)
    expect(read("products/product-2/index.html")).toContain("$29")
    expect(queriesRun(buildSite({ KS_PRODUCT_2_PRICE_BUMP: "9" }))).toBe(0)
  })
})

// (starts from what the incremental builds left: develop sources the nodes itself and reads no
// build output)
describe("e2e: kitchen sink in develop", () => {
  let child: ChildProcess
  let port: number
  beforeAll(async () => {
    port = await freePort()
    child = await startDevelop(site, { port })
  })
  // develop persists its state when it stops: wait for that before other tests touch .cache
  afterAll(() => stopProcess(child))

  it("serves onCreateDevServer routes (Express compatible app)", async () => {
    const res = await fetch(`http://localhost:${port}/api/hello/world`)
    expect(await res.json()).toEqual({ hello: "world" })
  })

  it("server-renders pages and serves page-data", async () => {
    const html = await (await fetch(`http://localhost:${port}/products/product-1`)).text()
    expect(html).toContain("<h1>Product 1</h1>")
    // CSS required from a CommonJS gatsby-browser.js is inlined during dev SSR
    expect(html).toContain("rgb(1, 2, 3)")
    const pageData = await (
      await fetch(`http://localhost:${port}/page-data/products/product-1/page-data.json`)
    ).json()
    expect(pageData.result.data.product.priceLabel).toBe("$10")
  })

  it("server-renders the CSS of a page on its first request (no flash of unstyled content)", async () => {
    // (the first request of /scripts in develop: the browser test below loads it later)
    const html = await (await fetch(`http://localhost:${port}/scripts`)).text()
    const head = html.slice(0, html.indexOf("</head>"))
    expect(head).toMatch(/<style[^>]* data-vite-dev-id="[^"]*scripts\.css">[^<]*rgb\(7, 8, 9\)/)
  })

  it("serves files in public/, also ones written while it runs (not HTML or page-data)", async () => {
    const get = (p: string, accept = "*/*") =>
      fetch(`http://localhost:${port}${p}`, { headers: { accept } })
    // e.g. an image a remark plugin copies to public/static while develop runs
    const dir = path.join(site, "public/static/develop-test")
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, "linked.txt"), "linked file")
    fs.writeFileSync(path.join(dir, ".well-known.json"), "{}")
    try {
      let res = await get("/static/develop-test/linked.txt")
      expect(res.status).toBe(200)
      expect(res.headers.get("content-type")).toMatch(/^text\/plain/)
      expect(await res.text()).toBe("linked file")
      expect((await get("/static/develop-test/.well-known.json")).status).toBe(200)
      expect((await get("/static/develop-test/missing.txt")).status).toBe(404)
      // HTML and page-data of an earlier build are not served: develop renders them itself
      fs.writeFileSync(path.join(dir, "page.html"), "stale build output")
      res = await get("/static/develop-test/page.html")
      expect(await res.text()).not.toContain("stale build output")
      fs.mkdirSync(path.join(site, "public/page-data/develop-test"), { recursive: true })
      fs.writeFileSync(path.join(site, "public/page-data/develop-test/page-data.json"), "{}")
      expect((await get("/page-data/develop-test/page-data.json")).status).toBe(404)
      // pages are still rendered by develop
      const html = await (await get("/about", "text/html")).text()
      expect(html).toContain('<p id="greeting">hi from cjs</p>')
    } finally {
      removeSite(dir)
      fs.rmSync(path.join(site, "public/page-data/develop-test"), { recursive: true, force: true })
    }
  })

  it("server-renders ES modules that require() CommonJS files of the site", async () => {
    const html = await (await fetch(`http://localhost:${port}/about`)).text()
    expect(html).toContain('<p id="greeting">hi from cjs</p>')
  })

  it("answers GraphQL requests", async () => {
    const res = await fetch(`http://localhost:${port}/___graphql`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "{ allProduct { totalCount } }" }),
    })
    expect((await res.json()).data.allProduct.totalCount).toBe(3)
    // SitePage nodes: nothing read them so far, they are created for this query
    const pages = await fetch(`http://localhost:${port}/___graphql`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "{ allSitePage { nodes { path pageContext } } }" }),
    })
    const nodes = (await pages.json()).data.allSitePage.nodes
    expect(nodes.map((n: { path: string }) => n.path)).toEqual(
      expect.arrayContaining(["/about", "/products/product-1"]),
    )
  })

  it.skipIf(!chromium)("runs Script components in the browser", async () => {
    const browser = await chromium.launch()
    try {
      const { page, errors } = await newPage(browser)
      await page.goto(`http://localhost:${port}/about`)
      await page.waitForFunction(() => (window as any).__initialClientRender === true)
      // about.tsx require()s a CommonJS file
      expect(await page.textContent("#greeting")).toBe("hi from cjs")
      await page.click("#to-scripts")
      await expect.poll(() => page.textContent("#post-hydrate-target")).toBe("post-hydrate ran")
      await expect
        .poll(() => page.textContent("#off-main-thread-target"))
        .toBe("off-main-thread ran on the main thread")
      // full page load (dev SSR + hydration)
      await page.goto(`http://localhost:${port}/scripts`)
      await expect.poll(() => page.textContent("#idle-target")).toBe("idle ran")
      await expect.poll(() => page.textContent("#src-loaded")).toBe("loaded")
      await page.waitForFunction(() => (window as any).__initialClientRender === true)
      expect(errors.filter((e) => !e.includes("[vite]"))).toEqual([])
    } finally {
      await browser.close()
    }
  })
})

describe("e2e: kitchen sink with the sqlite datastore", () => {
  const build = (env: Record<string, string> = {}, clean = true) => {
    if (clean) {
      fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
      fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
    }
    return execFile(process.execPath, [bin, "build", "--prefix-paths"], {
      cwd: site,
      env: { ...process.env, GOATLY_SILENT: "", CI: "1", ...env },
    })
  }

  it("builds exactly the same site as the default logfile store (also with query workers)", () => {
    // (the first build of the file: the same pages, whatever CI, GOATLY_SILENT and the stale
    // fragment it started with)
    const expected = firstBuild
    build({ KS_DATASTORE: "sqlite" })
    expect(fs.existsSync(path.join(site, ".cache/data/nodes.sqlite"))).toBe(true)
    expect(builtPages()).toEqual(expected)
    build({
      KS_DATASTORE: "sqlite",
      GOATLY_PARALLEL_QUERY_THRESHOLD: "1",
      GOATLY_RENDER_WORKERS: "2",
    })
    expect(builtPages()).toEqual(expected)
  })

  it("does not trust nodes changed by a develop session (written in place)", async () => {
    build({ KS_DATASTORE: "sqlite" })
    const env = { KS_DATASTORE: "sqlite", KS_PRODUCT_2_PRICE_BUMP: "4" }
    expect(await developSession(await freePort(), env)).toBe(0)
    build(env, false)
    expect(read("products/product-2/index.html")).toContain("$24")
    expect(read("index.html")).toContain("$24")
  })
})
