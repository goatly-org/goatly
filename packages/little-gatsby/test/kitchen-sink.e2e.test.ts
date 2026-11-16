import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { createRequire } from "node:module"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

const site = path.resolve(import.meta.dirname, "fixtures/kitchen-sink")
const bin = path.resolve(import.meta.dirname, "../bin/little-gatsby.js")
const read = (p: string) => fs.readFileSync(path.join(site, "public", p), "utf8")

/** Playwright is optional (browser tests are skipped without it) */
const chromium: any = (() => {
  try {
    return createRequire(import.meta.url)("playwright").chromium
  } catch {
    return undefined
  }
})()

const THIRD_PARTY_URL = "http://127.0.0.1:47123/third-party.js"

/** A third-party host without CORS headers (Partytown can only load it through the proxy). */
async function startThirdParty(): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    if (req.url === "/third-party.js") {
      res.setHeader("content-type", "text/javascript")
      res.setHeader("set-cookie", "tracking=1")
      res.end(
        `document.getElementById("pt-third-party-target").textContent = "third-party script ran";`,
      )
      return
    }
    res.statusCode = 404
    res.end()
  })
  await new Promise<void>((resolve) => server.listen(47123, "127.0.0.1", resolve))
  return server
}

function waitForOutput(child: ChildProcess, text: string, name: string) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${name} did not start:\n${output}`)), 60_000)
    let output = ""
    const onData = (d: unknown) => {
      output += String(d)
      if (output.includes(text)) {
        clearTimeout(timer)
        resolve()
      }
    }
    child.stdout!.on("data", onData)
    child.stderr!.on("data", (d) => (output += String(d)))
    child.on("exit", (code) => reject(new Error(`${name} exited with ${code}:\n${output}`)))
  })
}

/** runs `develop` until it is ready, then stops it like Ctrl+C (it persists its nodes) */
async function developSession(port: number, env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [bin, "develop", "-p", String(port)], {
    cwd: site,
    stdio: "pipe",
    env: { ...process.env, ...env },
  })
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve))
  await waitForOutput(child, "/___graphql", "dev server")
  child.kill("SIGTERM")
  return exited
}

async function newPage(browser: any) {
  const page = await browser.newPage()
  // count Partytown update notifications sent while Partytown still runs the initial scripts
  await page.addInitScript(() => {
    const w = window as any
    w.__ptupdatesBeforeInit = 0
    document.addEventListener("pt0", () => (w.__pt0 = true))
    window.addEventListener("ptupdate", () => {
      if (!w.__pt0) w.__ptupdatesBeforeInit++
    })
  })
  const errors: string[] = []
  page.on("console", (m: any) => {
    if (m.type() === "error") errors.push(m.text())
  })
  page.on("pageerror", (e: Error) => errors.push(String(e)))
  return { page, errors }
}

describe("e2e: kitchen sink (local TS plugin, collection routes, slices, pathPrefix, trailingSlash never)", () => {
  beforeAll(() => {
    fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
    fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
    execFileSync(process.execPath, [bin, "build", "--prefix-paths"], {
      cwd: site,
      stdio: "pipe",
      env: { ...process.env, LITTLE_GATSBY_SILENT: "1" },
    })
  })

  it("sources nodes from a local TypeScript plugin with validated options and type builders", () => {
    const html = read("index.html")
    expect(html).toContain("Product 3")
    expect(html).toContain("$30")
    // sorted by price DESC
    expect(html.indexOf("Product 3")).toBeLessThan(html.indexOf("Product 1"))
  })

  it("creates collection route pages and gatsbyPath links (trailingSlash: never, pathPrefix)", () => {
    const html = read("products/product-2/index.html")
    expect(html).toContain("<h1>Product 2</h1>")
    expect(html).toContain('data-testid="param">product-2<')
    expect(read("index.html")).toContain('href="/prefix/products/product-1"')
  })

  it("renders slices with sliceContext and placeholder props", () => {
    expect(read("index.html")).toMatch(
      /<header data-testid="slice">Hello from a slice(<!-- -->)? (<!-- -->)?\(index\)<\/header>/,
    )
    expect(JSON.parse(read("slice-data/header.json")).result.sliceContext.greeting).toBe(
      "Hello from a slice",
    )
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

  it("server-renders off-main-thread scripts with the Partytown snippet", () => {
    const html = read("partytown/index.html")
    const head = html.slice(0, html.indexOf("</head>"))
    expect(head).toMatch(/<script data-partytown="">/)
    expect(head).toContain('"lib":"/prefix/~partytown/"')
    expect(head).toContain('.concat(["ptEvents.push"])')
    // resolveUrl proxies allowed scripts loaded by third-party scripts themselves
    expect(head).toContain(JSON.stringify(THIRD_PARTY_URL).slice(1, -1))
    expect(html).toMatch(
      /<script id="pt-inline" type="text\/partytown" data-strategy="off-main-thread">document\.getElementById/,
    )
    expect(html).toContain(
      `<script id="pt-third-party" type="text/partytown" data-strategy="off-main-thread" src="/prefix/__third-party-proxy?url=${encodeURIComponent(THIRD_PARTY_URL)}">`,
    )
    // only pages with off-main-thread scripts get the snippet
    expect(read("about/index.html")).not.toContain("data-partytown")
  })

  it("copies the Partytown library and creates rewrites for proxied URLs", () => {
    expect(fs.existsSync(path.join(site, "public/~partytown/partytown-sw.js"))).toBe(true)
    expect(fs.existsSync(path.join(site, "public/~partytown/partytown.js"))).toBe(true)
    expect(fs.existsSync(path.join(site, "public/~partytown/debug"))).toBe(false)
    const redirects = JSON.parse(fs.readFileSync(path.join(site, ".cache/redirects.json"), "utf8"))
    expect(redirects).toContainEqual(
      expect.objectContaining({
        fromPath: `/prefix/__third-party-proxy?url=${encodeURIComponent(THIRD_PARTY_URL)}`,
        toPath: THIRD_PARTY_URL,
        statusCode: 200,
      }),
    )
    const state = JSON.parse(fs.readFileSync(path.join(site, ".cache/html-state.json"), "utf8"))
    expect(state.partytown).toEqual(["/partytown"])
  })
})

describe("e2e: kitchen sink incremental builds", () => {
  const buildSite = (env: Record<string, string> = {}) =>
    execFileSync(process.execPath, [bin, "build", "--prefix-paths"], {
      cwd: site,
      encoding: "utf8",
      env: { ...process.env, LITTLE_GATSBY_SILENT: "", CI: "1", ...env },
    })
  const line = (out: string, re: RegExp) => out.split("\n").find((l) => re.test(l)) ?? ""
  const queriesRun = (out: string) => {
    const sequential = /run page queries - [\d.]+s - (\d+)\//.exec(out)
    if (sequential) return Number(sequential[1])
    return Number(/(\d+) queries/.exec(line(out, /run page queries and build static HTML/))?.[1])
  }
  const htmlUnchanged = (out: string) =>
    Number(/(\d+) unchanged/.exec(line(out, /static HTML/))?.[1] ?? 0)
  const pageData = (p: string) => JSON.parse(read(`page-data/${p}/page-data.json`)).result.data

  afterAll(() => {
    // leave the fixture as the other tests expect it
    buildSite()
  })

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
    expect(pageData("products/product-1").product.priceLabel).toBe("$10")
    const back = buildSite()
    expect(queriesRun(back)).toBe(2)
    expect(read("products/product-2/index.html")).toContain("$20")
  })

  it("renders pages with unchanged queries from their page-data when the HTML is missing", () => {
    fs.rmSync(path.join(site, "public/about/index.html"))
    fs.rmSync(path.join(site, "public/page-data/products/product-3"), { recursive: true })
    const out = buildSite()
    // product-3 lost its result: its query runs again
    expect(queriesRun(out)).toBe(1)
    expect(htmlUnchanged(out)).toBe(4)
    expect(read("about/index.html")).toContain("About</h1>")
    expect(pageData("products/product-3").product.priceLabel).toBe("$30")
  })

  it("does not trust the output of a failed build", () => {
    // the failing build writes pages before it fails (the about page has to be rendered)
    fs.rmSync(path.join(site, "public/about/index.html"))
    expect(() => buildSite({ KS_FAIL_ABOUT: "1", KS_PRODUCT_2_PRICE_BUMP: "3" })).toThrow()
    const state = JSON.parse(fs.readFileSync(path.join(site, ".cache/html-state.json"), "utf8"))
    expect(state.ssrHash).toBe("")
    // back to the previous input: every page is rendered again, the changed query runs again
    const out = buildSite()
    expect(htmlUnchanged(out)).toBe(0)
    expect(queriesRun(out)).toBeGreaterThanOrEqual(1)
    expect(read("products/product-2/index.html")).toContain("$20")
  })

  it("works the same with parallel query running", () => {
    const parallel = {
      LITTLE_GATSBY_PARALLEL_QUERY_THRESHOLD: "1",
      LITTLE_GATSBY_RENDER_WORKERS: "2",
    }
    const out = buildSite({ ...parallel, KS_PRODUCT_2_PRICE_BUMP: "7" })
    expect(out).toContain("run page queries and build static HTML")
    expect(queriesRun(out)).toBe(2)
    expect(htmlUnchanged(out)).toBe(4)
    expect(read("index.html")).toContain("$27")
    fs.rmSync(path.join(site, "public/about/index.html"))
    const again = buildSite({ ...parallel, KS_PRODUCT_2_PRICE_BUMP: "7" })
    // no queries: the parallel path is not even used
    expect(queriesRun(again)).toBe(0)
    expect(htmlUnchanged(again)).toBe(5)
    expect(read("about/index.html")).toContain("About</h1>")
    const state = JSON.parse(
      fs.readFileSync(path.join(site, ".cache/data/query-state.json"), "utf8"),
    )
    expect(state.pages["/"].c).toEqual(["Product"])
    expect(state.pages["/products/product-2"].n).toHaveLength(1)
  })

  it("does not trust nodes changed by a develop session", async () => {
    buildSite()
    // develop sources a changed price and persists its nodes when it stops
    expect(await developSession(8457, { KS_PRODUCT_2_PRICE_BUMP: "9" })).toBe(0)
    // the build creates the same nodes again: unchanged for the restored store, but not for the
    // previous build's query results
    const out = buildSite({ KS_PRODUCT_2_PRICE_BUMP: "9" })
    expect(queriesRun(out)).toBe(2)
    expect(read("products/product-2/index.html")).toContain("$29")
    expect(queriesRun(buildSite({ KS_PRODUCT_2_PRICE_BUMP: "9" }))).toBe(0)
  })
})

describe.skipIf(!chromium)("e2e: kitchen sink in the browser (little-gatsby serve)", () => {
  let server: ChildProcess
  let thirdParty: http.Server
  let browser: any
  const port = 8457
  const url = (p: string) => `http://127.0.0.1:${port}/prefix${p}`

  beforeAll(async () => {
    thirdParty = await startThirdParty()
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
    server?.kill()
    thirdParty?.close()
  })

  it("runs off-main-thread scripts with Partytown after a full page load", async () => {
    const { page, errors } = await newPage(browser)
    await page.goto(url("/partytown"))
    await expect.poll(() => page.textContent("#pt-inline-target")).toBe("inline script ran")
    await expect
      .poll(() => page.textContent("#pt-third-party-target"))
      .toBe("third-party script ran")
    // executed by Partytown in its web worker (it marks the elements), not by the browser
    expect(await page.getAttribute("#pt-inline", "type")).toBe("text/partytown-x")
    expect(await page.getAttribute("#pt-third-party", "type")).toBe("text/partytown-x")
    // forwarded functions are stubbed on the main thread
    expect(await page.evaluate(() => typeof (window as any).ptEvents?.push)).toBe("function")
    await page.waitForFunction(() => (window as any).__initialClientRender === true)
    // a script rendered only on the client (after hydration) runs too
    await expect.poll(() => page.textContent("#pt-client-target")).toBe("client script ran")
    // Partytown found the server-rendered scripts itself – it was not notified while running them
    expect(await page.evaluate(() => (window as any).__ptupdatesBeforeInit)).toBe(0)
    expect(errors).toEqual([])
    await page.close()
  })

  it("runs off-main-thread scripts after client-side navigation", async () => {
    const { page, errors } = await newPage(browser)
    await page.goto(url("/about"))
    await page.waitForFunction(() => (window as any).__initialClientRender === true)
    expect(await page.$("script[data-partytown]")).toBeNull()
    await page.evaluate(() => ((window as any).__noReload = true))
    await page.click("#to-partytown")
    await expect.poll(() => page.textContent("#pt-inline-target")).toBe("inline script ran")
    await expect
      .poll(() => page.textContent("#pt-third-party-target"))
      .toBe("third-party script ran")
    expect(await page.evaluate(() => (window as any).__noReload)).toBe(true)
    // like the other strategies, a script runs once per session: navigating away and back renders
    // it as already executed
    await page.click("#to-about")
    await page.waitForSelector("#to-partytown")
    await page.click("#to-partytown")
    await page.waitForSelector("#pt-inline", { state: "attached" })
    expect(await page.getAttribute("#pt-inline", "type")).toBe("text/partytown-x")
    expect(await page.textContent("#pt-inline-target")).toBe("pending")
    expect(await page.$$("script[data-partytown]")).toHaveLength(1)
    expect(errors).toEqual([])
    await page.close()
  })
})

describe("e2e: kitchen sink in develop", () => {
  let child: ChildProcess
  let thirdParty: http.Server
  const port = 8456
  beforeAll(async () => {
    thirdParty = await startThirdParty()
    child = spawn(process.execPath, [bin, "develop", "-p", String(port)], {
      cwd: site,
      stdio: "pipe",
    })
    await waitForOutput(child, "/___graphql", "dev server")
  })
  afterAll(() => {
    child?.kill()
    thirdParty?.close()
  })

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

  it("answers GraphQL requests", async () => {
    const res = await fetch(`http://localhost:${port}/___graphql`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "{ allProduct { totalCount } }" }),
    })
    expect((await res.json()).data.allProduct.totalCount).toBe(3)
  })

  it("serves the Partytown library and the third-party proxy", async () => {
    const lib = await fetch(`http://localhost:${port}/~partytown/partytown-sw.js`)
    expect(lib.status).toBe(200)
    expect(lib.headers.get("content-type")).toMatch(/javascript/)
    const html = await (await fetch(`http://localhost:${port}/partytown`)).text()
    expect(html).toContain('<script data-partytown="">')
    expect(html).toContain('"lib":"/~partytown/"')
    expect(html).toContain(`src="/__third-party-proxy?url=${encodeURIComponent(THIRD_PARTY_URL)}"`)
    const proxied = await fetch(
      `http://localhost:${port}/__third-party-proxy?url=${encodeURIComponent(THIRD_PARTY_URL)}`,
    )
    expect(proxied.headers.get("content-type")).toBe("text/javascript")
    expect(proxied.headers.get("set-cookie")).toBeNull()
    expect(await proxied.text()).toContain("third-party script ran")
    const denied = await fetch(
      `http://localhost:${port}/__third-party-proxy?url=${encodeURIComponent("http://127.0.0.1:47123/other.js")}`,
    )
    expect(denied.status).toBe(403)
  })

  it.skipIf(!chromium)("runs off-main-thread scripts in the browser", async () => {
    const browser = await chromium.launch()
    try {
      const { page, errors } = await newPage(browser)
      await page.goto(`http://localhost:${port}/about`)
      await page.waitForFunction(() => (window as any).__initialClientRender === true)
      await page.click("#to-partytown")
      await expect.poll(() => page.textContent("#pt-inline-target")).toBe("inline script ran")
      await expect
        .poll(() => page.textContent("#pt-third-party-target"))
        .toBe("third-party script ran")
      // full page load (dev SSR + hydration)
      await page.goto(`http://localhost:${port}/partytown`)
      await expect.poll(() => page.textContent("#pt-inline-target")).toBe("inline script ran")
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
    return execFileSync(process.execPath, [bin, "build", "--prefix-paths"], {
      cwd: site,
      encoding: "utf8",
      env: { ...process.env, LITTLE_GATSBY_SILENT: "", CI: "1", ...env },
    })
  }
  /** HTML and page-data of all pages */
  const output = () => {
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
  afterAll(() => build())

  it("builds exactly the same site as the memory store (also with query workers)", () => {
    build()
    const expected = output()
    build({ KS_DATASTORE: "sqlite" })
    expect(fs.existsSync(path.join(site, ".cache/data/nodes.sqlite"))).toBe(true)
    expect(output()).toEqual(expected)
    build({
      KS_DATASTORE: "sqlite",
      LITTLE_GATSBY_PARALLEL_QUERY_THRESHOLD: "1",
      LITTLE_GATSBY_RENDER_WORKERS: "2",
    })
    expect(output()).toEqual(expected)
  })

  it("does not trust nodes changed by a develop session (written in place)", async () => {
    build({ KS_DATASTORE: "sqlite" })
    const env = { KS_DATASTORE: "sqlite", KS_PRODUCT_2_PRICE_BUMP: "4" }
    expect(await developSession(8458, env)).toBe(0)
    build(env, false)
    expect(read("products/product-2/index.html")).toContain("$24")
    expect(read("index.html")).toContain("$24")
  })
})
