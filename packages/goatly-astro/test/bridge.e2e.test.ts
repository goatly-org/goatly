import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { chromium, newPage, stopProcess } from "../../goatly/test/e2e-helpers"

/**
 * A Gatsby site on its way to Astro (test/fixtures/site), built and developed with `astro build`
 * and `astro dev`:
 *
 * - goatly's pages: `/`, `/legacy/`, `/blog/*`, the 404 page (src/pages, gatsby-node),
 * - Astro's pages: `/about/` (which the Gatsby site has too), `/notes/[slug]` from a content
 *   collection that reads goatly's Markdown nodes, and the endpoint `/feed.json`,
 * - a component of the Gatsby site (`Link`, `useStaticQuery`, `navigate`, JSX in a .js file) on
 *   both kinds of pages.
 */

const site = path.join(import.meta.dirname, "fixtures/site")
const astroBin = path.join(site, "node_modules/astro/bin/astro.mjs")
const dist = path.join(site, "dist")
const STATIC_PORT = 4731
const DEV_PORT = 4732
/**
 * The environment of `astro build` and `astro dev`: not Vitest's. (Astro's dev server installs no
 * request handler when it finds itself inside Vitest, and NODE_ENV is "test" here.)
 */
const env: NodeJS.ProcessEnv = {
  ...process.env,
  ASTRO_TELEMETRY_DISABLED: "1",
  NO_COLOR: "1",
  // (what browser code can read, as in Gatsby)
  GATSBY_GREETING: "hello",
}
for (const name of Object.keys(env))
  if (name === "NODE_ENV" || name === "TEST" || name.startsWith("VITEST")) delete env[name]

const read = (file: string) => fs.readFileSync(path.join(dist, file), "utf8")
const exists = (file: string) => fs.existsSync(path.join(dist, file))

/**
 * Astro needs a newer Node than goatly (its `engines`, e.g. ">=22.23.4"): on the oldest Node that
 * goatly supports, its CLI does not start.
 */
const astroRunsHere = (() => {
  const { engines } = JSON.parse(
    fs.readFileSync(path.join(site, "node_modules/astro/package.json"), "utf8"),
  )
  const minimum = /^>=\s*(\d+)\.(\d+)\.(\d+)$/.exec(String(engines?.node ?? "").trim())
  if (!minimum) return true
  const current = process.versions.node.split(".").map(Number)
  for (let i = 0; i < 3; i++) {
    const wanted = Number(minimum[i + 1])
    if (current[i]! !== wanted) return current[i]! > wanted
  }
  return true
})()

function clean() {
  for (const dir of [".cache", "public", "dist", ".astro"])
    fs.rmSync(path.join(site, dir), { recursive: true, force: true })
}

/** a static host: files of a directory, `index.html` for directories, `/404.html` for the rest */
function serveStatic(root: string, port: number): Promise<http.Server> {
  const types: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript",
    ".css": "text/css",
    ".json": "application/json",
    ".txt": "text/plain",
  }
  const server = http.createServer((req, res) => {
    const pathname = decodeURIComponent((req.url ?? "/").split("?")[0]!)
    let file = path.join(root, pathname)
    if (pathname.endsWith("/")) file = path.join(file, "index.html")
    let status = 200
    if (!file.startsWith(root) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      status = 404
      file = path.join(root, "404.html")
    }
    res.statusCode = status
    res.setHeader("Content-Type", types[path.extname(file)] ?? "application/octet-stream")
    res.end(fs.readFileSync(file))
  })
  return new Promise((resolve) => server.listen(port, () => resolve(server)))
}

async function waitForServer(url: string, child?: ChildProcess, output?: () => string) {
  const deadline = Date.now() + 90_000
  for (;;) {
    if (child && child.exitCode !== null)
      throw new Error(`the server exited with ${child.exitCode}:\n${output?.()}`)
    try {
      await fetch(url)
      return
    } catch {
      if (Date.now() > deadline) throw new Error(`no answer from ${url}:\n${output?.()}`)
      await new Promise((r) => setTimeout(r, 250))
    }
  }
}

const get = (base: string, pathname: string, accept = "text/html") =>
  fetch(base + pathname, { headers: { accept } })

/** the Astro page's islands are hydrated */
const hydrated = (page: any) =>
  page.waitForFunction(() => !document.querySelector("astro-island[ssr]"))

/** goatly's app runs on the page */
const goatlyStarted = (page: any) =>
  page.waitForFunction(() => typeof (window as any).___loader === "object")

/** navigating between the two kinds of pages, in a browser */
async function crossTheBridge(base: string, browser: any) {
  const { page, errors } = await newPage(browser)
  const failed: string[] = []
  page.on("response", (r: any) => {
    if (r.status() >= 400) failed.push(`${r.status()} ${r.url()}`)
  })
  const mark = () => page.evaluate(() => ((window as any).__sameDocument = true))
  const sameDocument = () => page.evaluate(() => (window as any).__sameDocument === true)

  // a page of goatly: its app hydrates it
  await page.goto(`${base}/`, { waitUntil: "networkidle" })
  await goatlyStarted(page)
  expect(await page.title()).toBe("Gatsby home")
  expect(await page.textContent('[data-testid="site-title"]')).toBe("Bridge fixture")
  await mark()

  // goatly → goatly: its client-side navigation
  await page.click('[data-testid="nav-legacy"]')
  await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Legacy page")
  expect(await sameDocument()).toBe(true)
  await page.click('[data-testid="counter"]')
  expect(await page.textContent('[data-testid="counter"]')).toBe("Gatsby count: 1")

  // goatly → Astro: `<Link>` loads the document (also for a page goatly has too)
  await page.click('[data-testid="nav-about"]')
  await page.waitForFunction(() =>
    document.querySelector("h1")?.textContent?.includes("the Astro version"),
  )
  expect(await sameDocument()).toBe(false)
  expect(new URL(page.url()).pathname).toBe("/about/")

  // the Gatsby component as an island: hydrated, with the location of the Astro page
  await hydrated(page)
  expect(await page.textContent('[data-testid="site-title"]')).toBe("Bridge fixture")
  expect(await page.getAttribute('[data-testid="nav-about"]', "class")).toBe("active")
  expect(await page.getAttribute('[data-testid="nav-legacy"]', "class")).toBeNull()
  await page.click('[data-testid="counter"]')
  await page.click('[data-testid="counter"]')
  expect(await page.textContent('[data-testid="counter"]')).toBe("Astro count: 2")
  await mark()

  // Astro → Astro: `<Link>` in an island goes through Astro's client router (both pages use it)
  await page.click('[data-testid="nav-note"]')
  await page.waitForFunction(
    () => document.querySelector('[data-testid="note-title"]')?.textContent === "First post",
  )
  expect(await sameDocument()).toBe(true)
  await hydrated(page)
  expect(await page.getAttribute('[data-testid="nav-note"]', "class")).toBe("active")

  // Astro → goatly: `<Link>` in an island loads goatly's page
  await page.click('[data-testid="nav-legacy"]')
  await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Legacy page")
  await goatlyStarted(page)
  expect(await sameDocument()).toBe(false)

  // `navigate()` in an island
  await page.goto(`${base}/about/`, { waitUntil: "networkidle" })
  await hydrated(page)
  await page.click('[data-testid="go-legacy"]')
  await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Legacy page")
  await goatlyStarted(page)

  // nothing failed on the way: no request for page-data of Astro's pages, no hydration errors
  expect(failed).toEqual([])
  expect(errors).toEqual([])
  await page.close()
}

describe.skipIf(!astroRunsHere)("e2e: astro build of a Gatsby site with Astro pages", () => {
  let output = ""
  let server: http.Server | undefined
  let browser: any

  beforeAll(async () => {
    clean()
    output = execFileSync(process.execPath, [astroBin, "build"], {
      cwd: site,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    })
    server = await serveStatic(dist, STATIC_PORT)
    browser = await chromium?.launch()
  })

  afterAll(async () => {
    await browser?.close()
    await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)))
  })

  it("builds goatly's pages and Astro's into one output directory", () => {
    // goatly's pages, with its browser runtime and page-data
    expect(read("index.html")).toContain("<h1>Gatsby home</h1>")
    expect(read("legacy/index.html")).toContain("<h1>Legacy page</h1>")
    expect(read("blog/first/index.html")).toContain("<strong>first</strong> post")
    expect(read("404.html")).toContain("Not found (Gatsby)")
    expect(JSON.parse(read("page-data/legacy/page-data.json")).path).toBe("/legacy/")
    expect(exists("page-data/app-data.json")).toBe(true)
    expect(fs.readdirSync(path.join(dist, "assets")).some((f) => f.startsWith("app-"))).toBe(true)
    // Astro's pages
    expect(read("about/index.html")).toContain("About (the Astro version)")
    expect(read("notes/second/index.html")).toContain("Second post")
    expect(fs.readdirSync(path.join(dist, "_astro")).length).toBeGreaterThan(0)
    // the Gatsby site's static/ is Astro's public directory
    expect(read("robots.txt")).toContain("User-agent")
  })

  it("a page both have is Astro's", () => {
    expect(read("about/index.html")).not.toContain("the Gatsby version")
    expect(output).toMatch(/Astro and goatly both built this page: \/about\/\. Astro's is used/)
    expect(output).toMatch(/goatly: 7 pages \(\d+ files\) added to Astro's output/)
  })

  it("marks Astro's pages for goatly's browser runtime", () => {
    for (const page of ["about", "notes/first", "notes/second", "notes/third"])
      expect(JSON.parse(read(`page-data/${page}/page-data.json`))).toEqual({ hostPage: true })
    // (not the endpoint)
    expect(exists("page-data/feed.json/page-data.json")).toBe(false)
  })

  it("builds goatly's browser runtime for a host", () => {
    // (the bundles are built in a child process of goatly's build: it has to know the build is
    // hosted. Without it the runtime is compiled without what reads the marker)
    const assets = path.join(dist, "assets")
    const bundles = fs.readdirSync(assets).filter((file) => file.endsWith(".js"))
    expect(
      bundles.some((file) => fs.readFileSync(path.join(assets, file), "utf8").includes("hostPage")),
    ).toBe(true)
  })

  it.skipIf(!chromium)("goatly's browser runtime has no page for the host's URLs", async () => {
    const { page, errors } = await newPage(browser)
    await page.goto(`http://localhost:${STATIC_PORT}/legacy/`, { waitUntil: "networkidle" })
    await goatlyStarted(page)
    const loaded = await page.evaluate(async () => {
      const loader = (window as any).___loader
      const describe = async (pathname: string) => {
        try {
          const resources = await loader.loadPage(pathname)
          return resources === null ? "no page" : `page ${resources.page.path}`
        } catch (e) {
          return `error: ${(e as Error).message}`
        }
      }
      return {
        own: await describe("/"),
        astro: await describe("/about/"),
        unknown: await describe("/nope/"),
      }
    })
    // an Astro page (its marker) and a URL neither has: no page, so navigating there loads the
    // document – not an error, and not goatly's 404 page rendered in place
    expect(loaded).toEqual({ own: "page /", astro: "no page", unknown: "no page" })
    // (the request for the page-data of the unknown URL is the only thing that fails)
    expect(errors.filter((e) => !e.includes("404"))).toEqual([])
    await page.close()
  })

  it("Astro pages and endpoints query goatly's data layer", () => {
    const about = read("about/index.html")
    expect(about).toContain('data-testid="description">A Gatsby site on its way to Astro<')
    expect(about).toContain('data-testid="post-count">3 posts<')
    // (variables: `limit: 2`)
    expect(JSON.parse(read("feed.json"))).toEqual([
      { fields: { slug: "first" }, frontmatter: { title: "First post" } },
      { fields: { slug: "second" }, frontmatter: { title: "Second post" } },
    ])
  })

  it("a content collection holds goatly's nodes, with their HTML", () => {
    const note = read("notes/first/index.html")
    expect(note).toContain('data-testid="note-title">First post<')
    expect(note).toContain(
      "<article><p>The <strong>first</strong> post, sourced by gatsby-source-filesystem.</p></article>",
    )
    expect(exists("notes/third/index.html")).toBe(true)
  })

  it("renders components of the Gatsby site in Astro pages", () => {
    const about = read("about/index.html")
    // useStaticQuery: the query ran in goatly's data layer
    expect(about).toContain('data-testid="site-title">Bridge fixture<')
    // <Link>: plain anchors, the active one by the URL of the Astro page
    expect(about).toMatch(/data-testid="nav-about" class="active" href="\/about\/"/)
    expect(about).toMatch(/data-testid="nav-legacy" href="\/legacy\/"/)
    expect(read("notes/second/index.html")).not.toMatch(/data-testid="nav-note" class="active"/)
    expect(read("notes/first/index.html")).toMatch(/data-testid="nav-note" class="active"/)
    // JSX in a .js file
    expect(about).toContain('data-testid="counter">Astro count<!-- -->: <!-- -->0<')
    // process.env.GATSBY_*: defined in Astro's bundles as in goatly's
    expect(about).toContain('data-testid="greeting" data-greeting="hello"')
    expect(read("legacy/index.html")).toContain('data-testid="greeting" data-greeting="hello"')
  })

  it.skipIf(!chromium)("links cross between goatly's pages and Astro's", async () => {
    await crossTheBridge(`http://localhost:${STATIC_PORT}`, browser)
  })

  it.skipIf(!chromium)("an unknown URL gets the site's 404 page", async () => {
    const { page, errors } = await newPage(browser)
    const response = await page.goto(`http://localhost:${STATIC_PORT}/nope/`)
    expect(response.status()).toBe(404)
    await page.waitForFunction(() =>
      document.querySelector("h1")?.textContent?.includes("Not found"),
    )
    expect(errors.filter((e) => !e.includes("404"))).toEqual([])
    await page.close()
  })

  it("builds again from goatly's cache", () => {
    const again = execFileSync(process.execPath, [astroBin, "build"], {
      cwd: site,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    })
    // goatly's incremental build: no page query runs again, no page is rendered again
    expect(again).toMatch(/run page queries - [\d.]+s - 0\/0 - 8 unchanged/)
    expect(again).toMatch(/build static HTML for pages - [\d.]+s - 0\/0 - 8 unchanged/)
    expect(read("legacy/index.html")).toContain("<h1>Legacy page</h1>")
    expect(read("about/index.html")).toContain("About (the Astro version)")
  })
})

describe.skipIf(!astroRunsHere)("e2e: astro dev of a Gatsby site with Astro pages", () => {
  const base = `http://localhost:${DEV_PORT}`
  const post = path.join(site, "content/blog/first.md")
  const added = path.join(site, "content/blog/fourth.md")
  const original = fs.readFileSync(post, "utf8")
  let child: ChildProcess | undefined
  let output = ""
  let browser: any

  beforeAll(async () => {
    // (--ignore-lock: in the foreground, also when Astro finds itself run by a coding agent)
    child = spawn(
      process.execPath,
      [astroBin, "dev", "--port", String(DEV_PORT), "--ignore-lock"],
      {
        cwd: site,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    )
    child.stdout!.on("data", (d) => (output += String(d)))
    child.stderr!.on("data", (d) => (output += String(d)))
    await waitForServer(`${base}/robots.txt`, child, () => output)
    browser = await chromium?.launch()
  })

  afterAll(async () => {
    fs.writeFileSync(post, original)
    fs.rmSync(added, { force: true })
    await browser?.close()
    await stopProcess(child)
  })

  it("serves goatly's pages and Astro's from one server", async () => {
    const titles: Record<string, string> = {}
    for (const pathname of ["/", "/legacy/", "/blog/first/", "/about/", "/notes/second/"]) {
      const response = await get(base, pathname)
      expect(response.status, pathname).toBe(200)
      titles[pathname] = /<title>([^<]*)<\/title>/.exec(await response.text())?.[1] ?? ""
    }
    expect(titles).toEqual({
      "/": "Gatsby home",
      "/legacy/": "Legacy page",
      "/blog/first/": "First post",
      // (both have it: Astro's)
      "/about/": "About (Astro)",
      "/notes/second/": "Second post (note)",
    })
    const notFound = await get(base, "/nope/")
    expect(notFound.status).toBe(404)
    expect(await notFound.text()).toContain("Not found (Gatsby)")
  })

  it("serves two Vite dev servers: goatly's under /__goatly/, Astro's at /", async () => {
    const home = await (await get(base, "/")).text()
    expect(home).toContain('src="/__goatly/@vite/client"')
    expect(home).toMatch(/src="\/__goatly\/@fs\/[^"]+client-entry\.js"/)
    for (const url of ["/__goatly/@vite/client", "/@vite/client"]) {
      const response = await get(base, url, "*/*")
      expect(response.status, url).toBe(200)
      expect(response.headers.get("content-type"), url).toContain("javascript")
    }
    const about = await (await get(base, "/about/")).text()
    expect(about).not.toContain("/__goatly/")
  })

  it("answers goatly's data requests, and marks Astro's pages", async () => {
    const legacy = await get(base, "/page-data/legacy/page-data.json", "*/*")
    expect((await legacy.json()).path).toBe("/legacy/")
    for (const page of ["about", "notes/first"]) {
      const marker = await get(base, `/page-data/${page}/page-data.json`, "*/*")
      expect(marker.status, page).toBe(200)
      expect(await marker.json()).toEqual({ hostPage: true })
    }
    // (a URL goatly has no page for is the host's to answer: no failed request)
    const unknown = await get(base, "/page-data/nope/page-data.json", "*/*")
    expect(await unknown.json()).toEqual({ hostPage: true })
    // GraphiQL, and queries against goatly's schema
    expect((await get(base, "/___graphql")).status).toBe(200)
    const result = await fetch(`${base}/___graphql`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "{ site { siteMetadata { title } } }" }),
    })
    expect(await result.json()).toEqual({
      data: { site: { siteMetadata: { title: "Bridge fixture" } } },
    })
  })

  it("serves Astro's endpoints and the shared static directory", async () => {
    const feed = await get(base, "/feed.json", "*/*")
    expect(await feed.json()).toHaveLength(2)
    const robots = await get(base, "/robots.txt", "*/*")
    expect(await robots.text()).toContain("User-agent")
  })

  it.skipIf(!chromium)("links cross between goatly's pages and Astro's", async () => {
    await crossTheBridge(base, browser)
  })

  it.skipIf(!chromium)("data changes reach both kinds of pages", async () => {
    const gatsby = await newPage(browser)
    const note = await newPage(browser)
    const about = await newPage(browser)
    await gatsby.page.goto(`${base}/`, { waitUntil: "networkidle" })
    await goatlyStarted(gatsby.page)
    await note.page.goto(`${base}/notes/first/`, { waitUntil: "networkidle" })
    await about.page.goto(`${base}/about/`, { waitUntil: "networkidle" })
    await gatsby.page.evaluate(() => ((window as any).__sameDocument = true))
    expect(await about.page.textContent('[data-testid="post-count"]')).toBe("3 posts")

    fs.writeFileSync(post, original.replace("First post", "First post (edited)"))
    // goatly's page: updated in place by goatly's dev server
    await gatsby.page.waitForFunction(() =>
      document.querySelector("li")?.textContent?.includes("First post (edited)"),
    )
    expect(await gatsby.page.evaluate(() => (window as any).__sameDocument)).toBe(true)
    // Astro's page of the content collection: loaded again with the collection's new entry
    await note.page.waitForFunction(
      () =>
        document.querySelector('[data-testid="note-title"]')?.textContent === "First post (edited)",
    )

    // a new node: what the Astro page's frontmatter queries
    fs.writeFileSync(added, "---\ntitle: Fourth post\ndate: 2026-04-01\n---\n\nThe fourth post.\n")
    await about.page.waitForFunction(
      () => document.querySelector('[data-testid="post-count"]')?.textContent === "4 posts",
    )
    expect([...gatsby.errors, ...note.errors, ...about.errors]).toEqual([])
    for (const { page } of [gatsby, note, about]) await page.close()
  })
})
