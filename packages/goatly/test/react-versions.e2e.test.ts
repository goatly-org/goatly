import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { chromium, newPage, stopProcess, waitForOutput, removeSite } from "./e2e-helpers"

/**
 * The same site (test/fixtures/react18) built, served and developed with React 18 (the fixture
 * itself) and React 19 (a temporary copy using the package's own React 19).
 */

const pkgDir = path.resolve(import.meta.dirname, "..")
const bin = path.join(pkgDir, "bin/goatly.js")
const fixture = path.join(import.meta.dirname, "fixtures/react18")
const SITE_TITLE = "React 18 fixture"

function react19Copy(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-react19-"))
  for (const entry of [
    "src",
    "static",
    "gatsby-config.mjs",
    "gatsby-ssr.tsx",
    "gatsby-browser.tsx",
    "package.json",
  ])
    fs.cpSync(path.join(fixture, entry), path.join(dir, entry), { recursive: true })
  const modules = path.join(dir, "node_modules")
  fs.mkdirSync(modules)
  fs.symlinkSync(pkgDir, path.join(modules, "gatsby"), "dir")
  for (const name of ["react", "react-dom"])
    fs.symlinkSync(
      fs.realpathSync(path.join(pkgDir, "node_modules", name)),
      path.join(modules, name),
      "dir",
    )
  return dir
}

const variants = [
  { major: 18, makeSite: () => fixture, serve: 8460, develop: 8461 },
  { major: 19, makeSite: react19Copy, serve: 8462, develop: 8463 },
]

/** the last span of the unicode page (React separates adjacent text with `<!-- -->`) */
const UNICODE_TAIL = /✓✓✓ (<!-- -->)?2999(<!-- -->)? 日本語<\/span><\/main>/
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const split = (html: string) => {
  const end = html.indexOf("</head>")
  return { head: html.slice(0, end), body: html.slice(end) }
}

/** what the browser shows of the Head elements */
function headState(page: any) {
  return page.evaluate(() => {
    const selectors = [
      "title",
      'meta[name="description"]',
      'link[rel="canonical"]',
      'meta[name="root-ctx"]',
    ]
    const counts: Record<string, { head: number; total: number }> = {}
    for (const s of selectors)
      counts[s] = {
        head: document.head.querySelectorAll(s).length,
        total: document.querySelectorAll(s).length,
      }
    return {
      counts,
      inBody: document.querySelectorAll(selectors.map((s) => `#___gatsby ${s}`).join(",")).length,
      title: document.title,
      description:
        document.head.querySelector('meta[name="description"]')?.getAttribute("content") ?? null,
      canonical: document.head.querySelectorAll('link[rel="canonical"]').length,
      lang: document.documentElement.getAttribute("lang"),
      bodyClass: document.body.className,
      icon: document.head.querySelectorAll('link[rel="icon"]').length,
      fromSsr: document.head.querySelectorAll('meta[name="from-ssr"]').length,
    }
  })
}

function expectCleanHead(state: Awaited<ReturnType<typeof headState>>) {
  for (const [selector, count] of Object.entries(state.counts) as Array<
    [string, { head: number; total: number }]
  >) {
    expect(count.total, selector).toBeLessThanOrEqual(1)
    expect(count.total, `${selector} outside <head>`).toBe(count.head)
  }
  expect(state.inBody).toBe(0)
  // onRenderBody / html.js elements are never touched
  expect(state.icon).toBe(1)
  expect(state.fromSsr).toBe(1)
}

/** the server-rendered DOM survived hydration (production builds report no hydration errors) */
const hydrated = (page: any) =>
  page.evaluate(() => {
    const w = window as any
    return !!w.__ssrNode?.isConnected && w.__ssrNode === document.getElementById("ssr-marker")
  })

const pathnameOf = (page: any): Promise<string> => page.evaluate(() => location.pathname)
/** console errors apart from the 404 responses the browser reports (pages and page-data) */
const without404 = (errors: string[]) => errors.filter((e) => !e.includes("status of 404"))

describe.each(variants)("e2e: React $major", ({ major, makeSite, serve, develop }) => {
  let site: string
  let expected: string
  const read = (p: string) => fs.readFileSync(path.join(site, "public", p), "utf8")

  beforeAll(() => {
    site = makeSite()
    expected = createRequire(path.join(site, "package.json"))("react/package.json").version
    fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
    fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
    execFileSync(process.execPath, [bin, "build"], {
      cwd: site,
      stdio: "pipe",
      env: { ...process.env, GOATLY_SILENT: "1" },
    })
  })
  afterAll(() => {
    if (site && site !== fixture) removeSite(site)
  })

  it("renders with the site's React on the server and in the browser bundle", () => {
    expect(expected.startsWith(`${major}.`)).toBe(true)
    expect(read("index.html")).toContain(`<p id="react-version-ssr">${expected}</p>`)
    const assets = path.join(site, "public/assets")
    const js = fs
      .readdirSync(assets)
      .filter((f) => f.endsWith(".js"))
      .map((f) => fs.readFileSync(path.join(assets, f), "utf8"))
      .join("\n")
    expect(js).toMatch(new RegExp(`version:\\s*[\`"']${escapeRe(expected)}[\`"']`))
    const other = major === 18 ? 19 : 18
    expect(js).not.toMatch(new RegExp(`version:\\s*[\`"']${other}\\.\\d+\\.\\d+[\`"']`))
  })

  it("writes no GraphQL types into a site that only uses graphql tags", () => {
    // (the React 18 fixture has a tsconfig.json: a TypeScript site)
    expect(fs.existsSync(path.join(site, "src/gatsby-graphql-env.d.ts"))).toBe(false)
  })

  it("puts the Head export into <head>", () => {
    const titles: Record<string, string> = {
      "index.html": `Home | ${SITE_TITLE}`,
      "about/index.html": `About | ${SITE_TITLE}`,
      "head-only-sq/index.html": "SQ https://example.com",
      "head-extras/index.html": `Extras | ${SITE_TITLE}`,
      "404.html": "Not found",
      "de/404.html": "Nicht gefunden",
      "de/404/index.html": "Nicht gefunden",
      "app/[...]/index.html": "App: [...]",
    }
    for (const [file, title] of Object.entries(titles)) {
      const { head, body } = split(read(file))
      expect(head.match(/<title[\s>]/g) ?? [], file).toHaveLength(1)
      expect(head, file).toMatch(new RegExp(`<title[^>]*>${escapeRe(title)}</title>`))
      expect(body, file).not.toMatch(/<title[\s>]/)
      expect(body, file).not.toContain('name="description"')
    }
    expect(split(read("index.html")).head).toContain('rel="canonical"')
    expect(split(read("about/index.html")).head).toMatch(
      /<meta name="description" content="About page"/,
    )
  })

  it.runIf(major === 18)("puts scripts and styles of the Head export into <head> too", () => {
    const { head } = split(read("head-extras/index.html"))
    const jsonLd = /<script type="application\/ld\+json"[^>]*>(.*?)<\/script>/.exec(head)
    expect(jsonLd).not.toBeNull()
    // React 18 HTML-escapes script text: un-escaped for valid JSON
    expect(JSON.parse(jsonLd![1]!).name).toBe('R18 <site> & "co"')
    expect(head).toContain("main>h1{color:rgb(1, 2, 3)}")
    // duplicate ids: the last element wins (like Gatsby)
    expect(head.match(/<meta id="dup"[^>]*>/g)).toEqual([
      '<meta id="dup" name="dup" content="b" data-gatsby-head="true"/>',
    ])
  })

  it("applies <html>/<body> attributes of the Head export over onRenderBody ones", () => {
    const about = read("about/index.html")
    expect(about).toMatch(/<html[^>]* lang="fr"/)
    expect(about).toMatch(/<body[^>]* class="about-body"/)
    expect(read("index.html")).toMatch(/<html[^>]* lang="en"/)
    for (const file of ["index.html", "about/index.html", "404.html"])
      expect(read(file)).toContain('data-ssr-body="yes"')
  })

  it("keeps gatsby-ssr components, the custom html.js and the wrappers", () => {
    const html = read("about/index.html")
    const { head, body } = split(html)
    expect(head).toContain('<link rel="icon" href="/icon.svg"/>')
    expect(head).toContain('<meta name="from-ssr" content="onRenderBody"/>')
    expect(head).toContain('<noscript id="custom-html">')
    expect(html).toMatch(/<body[^>]*><div id="pre-body"><\/div>/)
    expect(html).toContain('id="hydration-probe"')
    expect(body).toContain('data-testid="page-wrapper" data-path="/about/"')
    // wrapRootElement's context reaches the Head
    expect(head).toMatch(/<meta name="root-ctx" content="root-ctx"/)
  })

  it("records static queries used only by the Head", () => {
    const pageData = JSON.parse(read("page-data/head-only-sq/page-data.json"))
    // (and the static query of wrapRootElement's probe, see wrappers.tsx)
    const results = (pageData.staticQueryHashes as string[]).map(
      (hash) => JSON.parse(read(`page-data/sq/d/${hash}.json`)).data,
    )
    expect(results).toContainEqual({ site: { siteMetadata: { siteUrl: expect.any(String) } } })
    expect(read("index.html")).toContain("Hi from the header")
  })

  it("does not server-render Script components and builds client-only routes", () => {
    const html = read("scripts/index.html")
    for (const id of ["r18-post-hydrate", "r18-idle", "r18-html"]) expect(html).not.toContain(id)
    expect(JSON.parse(read("page-data/app/[...]/page-data.json")).matchPath).toBe("/app/*")
  })

  it("writes no NUL bytes (react-dom 18 pads stream chunks)", () => {
    const walk = (dir: string): string[] =>
      fs
        .readdirSync(dir, { withFileTypes: true })
        .flatMap((e) =>
          e.isDirectory()
            ? walk(path.join(dir, e.name))
            : e.name.endsWith(".html")
              ? [path.join(dir, e.name)]
              : [],
        )
    const files = walk(path.join(site, "public"))
    expect(files.length).toBeGreaterThan(5)
    for (const file of files) expect(fs.readFileSync(file).includes(0), file).toBe(false)
    expect(read("unicode/index.html")).toMatch(UNICODE_TAIL)
  })

  it("builds the 404 page of a site section (notFoundPages)", () => {
    for (const file of ["de/404.html", "de/404/index.html", "page-data/de/404.html/page-data.json"])
      expect(fs.existsSync(path.join(site, "public", file)), file).toBe(true)
    const pageData = JSON.parse(read("page-data/de/404.html/page-data.json"))
    expect(pageData.path).toBe("/de/404.html")
    expect(pageData).not.toHaveProperty("matchPath")
    const de = read("de/404.html")
    expect(de).toContain('window.pagePath="/de/404.html"')
    expect(de).toMatch(/<html[^>]* lang="de"/)
    expect(de).toContain("<h1>Seite nicht gefunden</h1>")
    // the site's 404 page is unchanged
    const root = read("404.html")
    expect(root).toContain('window.pagePath="/404.html"')
    expect(root).toMatch(/<html[^>]* lang="en"/)
    expect(root).toContain("<h1>Not found</h1>")
    expect(root).not.toContain("Seite nicht gefunden")
    const cache = (file: string) =>
      JSON.parse(fs.readFileSync(path.join(site, ".cache", file), "utf8"))
    expect(cache("not-found-pages.json")).toEqual({
      version: 1,
      pages: [{ prefix: "/de", path: "/de/404.html", source: "/de/404/", file: "de/404.html" }],
    })
    expect(cache("match-paths.json")).toEqual([{ path: "/app/[...]/", matchPath: "/app/*" }])
  })

  describe("goatly serve", () => {
    let server: ChildProcess
    const url = (p: string) => `http://127.0.0.1:${serve}${p}`

    beforeAll(async () => {
      server = spawn(process.execPath, [bin, "serve", "-p", String(serve), "-H", "127.0.0.1"], {
        cwd: site,
        stdio: "pipe",
      })
      await waitForOutput(server, "You can now view", "serve")
    })
    afterAll(() => stopProcess(server))

    it("answers unknown URLs with the 404 page of their section", async () => {
      const get = async (p: string) => {
        const res = await fetch(url(p), { redirect: "manual" })
        return { status: res.status, type: res.headers.get("content-type"), html: await res.text() }
      }
      const GERMAN = "<h1>Seite nicht gefunden</h1>"
      for (const p of ["/de/missing/", "/de/a/b/c", "/de/missing?x=1", "/de", "/de/%C3%BCber/"]) {
        const res = await get(p)
        expect(res.status, p).toBe(404)
        expect(res.type, p).toMatch(/^text\/html/)
        expect(res.html, p).toContain(GERMAN)
      }
      // whole path segments only, else the site's 404 page
      for (const p of ["/missing/", "/deutsch/missing/", "/de-at/x"]) {
        const res = await get(p)
        expect(res.status, p).toBe(404)
        expect(res.type, p).toMatch(/^text\/html/)
        expect(res.html, p).toContain("<h1>Not found</h1>")
        expect(res.html, p).not.toContain(GERMAN)
      }
      expect((await get("/app/x/")).status).toBe(200)
      // the 404 page's own URLs
      for (const p of ["/de/404.html", "/de/404/"]) {
        const res = await get(p)
        expect(res.status, p).toBe(200)
        expect(res.html, p).toContain(GERMAN)
      }
      expect((await get("/page-data/de/missing/page-data.json")).status).toBe(404)
    })

    describe.skipIf(!chromium)("in the browser", () => {
      let browser: any
      beforeAll(async () => {
        browser = await chromium.launch()
      })
      afterAll(() => browser?.close())

      const load = async (p: string) => {
        const { page, errors } = await newPage(browser, { warnings: true })
        const response = await page.goto(url(p))
        await page.waitForFunction(() => (window as any).__initialClientRender === true)
        return { page, errors, response }
      }

      it("hydrates without errors and keeps the Head in <head>", async () => {
        const { page, errors } = await load("/")
        expect(await hydrated(page)).toBe(true)
        await expect
          .poll(() => page.textContent("#react-version-client"))
          .toMatch(new RegExp(`^${escapeRe(expected)}/${escapeRe(expected)}`))
        const state = await headState(page)
        expectCleanHead(state)
        expect(state.title).toBe(`Home | ${SITE_TITLE}`)
        expect(state.description).toBe("Home page")
        expect(state.canonical).toBe(1)
        expect(await page.isVisible("[data-testid=header]")).toBe(true)
        expect(errors).toEqual([])
        await page.close()
      })

      it("lets the browser restore the scroll position on reload, before the first paint", async () => {
        const { page, errors } = await load("/about/")
        await page.evaluate(() => window.scrollTo(0, 1500))
        await expect
          .poll(() => page.evaluate(() => sessionStorage.getItem("@@scroll|/about/|initial")))
          .toBe("[0,1500]")
        // while the page is open, client-side navigation scrolls itself
        expect(await page.evaluate(() => history.scrollRestoration)).toBe("manual")
        // the scroll position of every frame from the start of the reloaded document
        await page.addInitScript(() => {
          const w = window as any
          w.__restoration = history.scrollRestoration
          w.__frames = []
          const frame = () => {
            w.__frames.push(Math.round(window.scrollY))
            if (!w.__initialClientRender) requestAnimationFrame(frame)
          }
          requestAnimationFrame(frame)
        })
        await page.reload()
        await page.waitForFunction(() => (window as any).__initialClientRender === true)
        const { restoration, frames } = await page.evaluate(() => ({
          restoration: (window as any).__restoration,
          frames: (window as any).__frames as number[],
        }))
        // the setting went back to "auto" when the page was left …
        expect(restoration).toBe("auto")
        // … so no frame was painted at the top before hydration
        expect(frames.length).toBeGreaterThan(0)
        expect(new Set(frames)).toEqual(new Set([1500]))
        expect(await page.evaluate(() => Math.round(window.scrollY))).toBe(1500)
        expect(await page.evaluate(() => history.scrollRestoration)).toBe("manual")
        expect(errors).toEqual([])
        await page.close()
      })

      it("scrolls on the first load once a wrapRootElement that renders it later shows the page", async () => {
        const scrollY = (page: any) => page.evaluate(() => Math.round(window.scrollY))
        // (the root renders the page after hydration: onInitialClientRender has run before)
        const { page, errors } = await load("/deferred-root/#deferred-target")
        await page.waitForSelector("#deferred-target")
        // like Gatsby: the first page's onRouteUpdate waits for the page, and the scroll too
        await expect.poll(() => page.evaluate(() => (window as any).__routeUpdates)).toBe(1)
        expect(await page.evaluate(() => (window as any).__pageAtRouteUpdate)).toBe(true)
        await expect.poll(() => scrollY(page)).toBeGreaterThan(2500)
        expect(errors).toEqual([])
        await page.close()

        // a saved position: the document is too short to restore it until the page is there
        const second = await load("/deferred-root/")
        await second.page.waitForSelector("#deferred-target")
        await second.page.evaluate(() => window.scrollTo(0, 1500))
        await expect
          .poll(() =>
            second.page.evaluate(() => sessionStorage.getItem("@@scroll|/deferred-root/|initial")),
          )
          .toBe("[0,1500]")
        await second.page.reload()
        await second.page.waitForFunction(() => (window as any).__initialClientRender === true)
        await second.page.waitForSelector("#deferred-target")
        await expect.poll(() => scrollY(second.page)).toBe(1500)
        expect(second.errors).toEqual([])
        await second.page.close()
      })

      it("updates the Head on client-side navigation (before onRouteUpdate)", async () => {
        const { page, errors } = await load("/")
        await page.evaluate(() => ((window as any).__noReload = true))
        await page.click("#to-about")
        await expect.poll(async () => (await headState(page)).title).toBe(`About | ${SITE_TITLE}`)
        let state = await headState(page)
        expectCleanHead(state)
        expect(state.description).toBe("About page")
        expect(state.canonical).toBe(0)
        expect(state.lang).toBe("fr")
        expect(state.bodyClass).toContain("about-body")
        const w = await page.evaluate(() => {
          const w = window as any
          return {
            title: w.__titleAtRouteUpdate,
            updates: w.__routeUpdates,
            noReload: w.__noReload,
          }
        })
        // (the first page's onRouteUpdate, then the navigation's)
        expect(w).toEqual({ title: `About | ${SITE_TITLE}`, updates: 2, noReload: true })
        await expect.poll(() => page.textContent("#gatsby-announcer")).toBe("Navigated to About")
        // back: the previous Head again, the about attributes are gone
        await page.goBack()
        await expect.poll(async () => (await headState(page)).title).toBe(`Home | ${SITE_TITLE}`)
        state = await headState(page)
        expectCleanHead(state)
        expect(state.canonical).toBe(1)
        expect(state.lang).toBe("en")
        expect(state.bodyClass).not.toContain("about-body")
        // back and forth: never duplicated
        for (let i = 0; i < 3; i++) {
          await page.click("#to-about")
          await expect.poll(async () => (await headState(page)).title).toBe(`About | ${SITE_TITLE}`)
          expectCleanHead(await headState(page))
          await page.click("#to-home")
          await expect.poll(async () => (await headState(page)).title).toBe(`Home | ${SITE_TITLE}`)
          expectCleanHead(await headState(page))
        }
        // wrapRootElement ran once (hydration), not again on each of the 8 navigations
        expect(await page.evaluate(() => (window as any).__wrapRootCalls)).toBe(1)
        // a memoized useStaticQuery consumer inside wrapRootElement rendered once (hydration) too
        expect(await page.evaluate(() => (window as any).__staticQueryProbeRenders)).toBe(1)
        expect(await page.isVisible("[data-testid=header]")).toBe(true)
        expect(errors).toEqual([])
        await page.close()
      })

      it("animates navigations to another page in a view transition (viewTransitions: true)", async () => {
        const { page, errors } = await newPage(browser, { warnings: true })
        // a swipe back, which the browser animates itself: its popstate event, with
        // hasUAVisualTransition (before the runtime's listeners, which run in their order)
        await page.addInitScript(() => {
          window.addEventListener("popstate", (event) => {
            const w = window as any
            if (!w.__swipeBack || !event.isTrusted) return
            w.__swipeBack = false
            event.stopImmediatePropagation()
            const init = { state: event.state, hasUAVisualTransition: true }
            window.dispatchEvent(new PopStateEvent("popstate", init))
          })
          // each view transition: when it starts, the browser has not captured the old page yet
          const start = document.startViewTransition.bind(document)
          document.startViewTransition = ((arg: any) => {
            const transition = start(arg)
            const heading = () => document.querySelector("h1")?.textContent ?? null
            const record: Record<string, unknown> = {
              to: location.pathname,
              types: Array.from(transition.types),
              oldPage: heading(),
            }
            const w = window as any
            ;(w.__viewTransitions ??= []).push(record)
            // what the browser captures as the new page: rendered and scrolled
            void transition.updateCallbackDone.then(() => {
              record.newPage = heading()
              record.scrollY = Math.round(window.scrollY)
            })
            return transition
          }) as typeof document.startViewTransition
        })
        await page.goto(url("/"))
        await page.waitForFunction(() => (window as any).__initialClientRender === true)
        await page.evaluate(() => ((window as any).__noReload = true))
        const transitions = () => page.evaluate(() => (window as any).__viewTransitions ?? [])
        const scrollY = () => page.evaluate(() => Math.round(window.scrollY))
        const transition = (from: string, to: string, direction: string, scrollY = 0) => ({
          to,
          types: [direction],
          oldPage: from === "/" ? "Home" : "About",
          newPage: to === "/" ? "Home" : "About",
          // the new page is captured where it is scrolled to
          scrollY,
        })
        await page.click("#to-about")
        const first = transition("/", "/about/", "forward")
        await expect.poll(transitions).toEqual([first])
        await page.evaluate(() => window.scrollTo(0, 1500))
        // (saved under the key of the entry the navigation pushed)
        await expect
          .poll(() =>
            page.evaluate(() =>
              Object.keys(sessionStorage).some(
                (key) =>
                  key.startsWith("@@scroll|/about/|") && sessionStorage.getItem(key) === "[0,1500]",
              ),
            ),
          )
          .toBe(true)
        // back and forward are "back" and "forward", with the position of the entry restored
        await page.goBack()
        await expect.poll(transitions).toEqual([first, transition("/about/", "/", "back")])
        await page.goForward()
        const third = transition("/", "/about/", "forward", 1500)
        await expect.poll(transitions).toEqual([first, transition("/about/", "/", "back"), third])
        expect(await scrollY()).toBe(1500)
        const sofar = (await transitions()).length

        // a link to a fragment of the page: no view transition
        await page.click("#to-about-end")
        await expect.poll(scrollY).toBeGreaterThan(2000)
        await page.waitForTimeout(100)
        expect(await transitions()).toHaveLength(sofar)
        // viewTransition={false}: none either
        await page.click("#to-home-instant")
        await expect.poll(() => page.textContent("h1")).toBe("Home")
        await page.waitForTimeout(100)
        expect(await transitions()).toHaveLength(sofar)
        // the link's types, with a direction: it replaces "forward"
        await page.click("#to-about")
        await expect.poll(transitions).toHaveLength(sofar + 1)
        await page.click("#to-home-back")
        await expect
          .poll(async () => (await transitions())[sofar + 1])
          .toEqual({
            ...transition("/about/", "/", "forward"),
            types: ["slide", "back"],
          })

        // back that the browser animated itself (a swipe): no view transition on top
        await page.evaluate(() => ((window as any).__swipeBack = true))
        await page.goBack()
        await expect.poll(() => page.textContent("h1")).toBe("About")
        await page.waitForTimeout(100)
        expect(await transitions()).toHaveLength(sofar + 2)
        expect(await page.evaluate(() => (window as any).__noReload)).toBe(true)
        expect(errors).toEqual([])
        await page.close()
      })

      it("does not keep <html>/<body> attributes of the first page's Head", async () => {
        const { page, errors } = await load("/about/")
        let state = await headState(page)
        expect(state.lang).toBe("fr")
        expect(state.bodyClass).toContain("about-body")
        await page.click("#to-home")
        await expect.poll(async () => (await headState(page)).title).toBe(`Home | ${SITE_TITLE}`)
        state = await headState(page)
        expect(state.lang).not.toBe("fr")
        expect(state.bodyClass).not.toContain("about-body")
        expect(errors).toEqual([])
        await page.close()
      })

      it("renders Heads with static queries, client-only routes and the 404 page", async () => {
        const { page, errors } = await load("/")
        await page.click("#to-sq")
        await expect.poll(async () => (await headState(page)).title).toBe("SQ https://example.com")
        await page.goto(url("/app/profile/42/"))
        await page.waitForFunction(() => (window as any).__initialClientRender === true)
        await expect.poll(async () => (await headState(page)).title).toBe("App: profile/42")
        await page.click("#to-settings")
        await expect.poll(async () => (await headState(page)).title).toBe("App: settings")
        const missing = await page.goto(url("/nope/"))
        expect(missing.status()).toBe(404)
        await page.waitForFunction(() => (window as any).__initialClientRender === true)
        const state = await headState(page)
        expect(state.title).toBe("Not found")
        expect(state.inBody).toBe(0)
        // (the browser reports the 404 status of the page itself)
        expect(errors.filter((e) => !e.includes("status of 404"))).toEqual([])
        await page.close()
      })

      it("runs Script components once per session", async () => {
        const { page, errors } = await load("/scripts/")
        await expect.poll(() => page.textContent("#post-hydrate-target")).toBe("post-hydrate ran")
        await expect.poll(() => page.textContent("#idle-target")).toBe("idle ran")
        await expect
          .poll(() => page.textContent("#html-target"))
          .toBe("dangerouslySetInnerHTML ran")
        await expect.poll(() => page.textContent("#src-loaded")).toBe("loaded")
        await page.click("#to-home")
        await page.waitForSelector("#to-scripts")
        await page.click("#to-scripts")
        await expect.poll(() => page.textContent("#src-loaded")).toBe("loaded")
        expect(
          await page.evaluate(() => [(window as any).__inlineRuns, (window as any).__extRuns]),
        ).toEqual([1, 1])
        expect(errors).toEqual([])
        await page.close()
      })

      it("runs and applies scripts and styles of the Head export once", async () => {
        const { page, errors } = await load("/head-extras/")
        expect(await hydrated(page)).toBe(true)
        const runs = () =>
          page.evaluate(() => {
            const w = window as any
            return [w.__headRuns, w.__closeRuns, w.__ampRuns, w.__close, w.__amp]
          })
        const expectedRuns =
          major === 18 ? [1, 1, 1, "</script>", "Q&amp;A"] : [1, undefined, 1, undefined, "Q&amp;A"]
        expect(await runs()).toEqual(expectedRuns)
        const jsonLd = await page.evaluate(
          () => document.querySelector('script[type="application/ld+json"]')!.textContent,
        )
        expect(JSON.parse(jsonLd!).name).toBe('R18 <site> & "co"')
        // (after the global stylesheet with the same specificity, like Gatsby 5)
        expect(
          await page.evaluate(() => getComputedStyle(document.querySelector("h1")!).color),
        ).toBe("rgb(1, 2, 3)")
        if (major === 18) {
          expect(
            await page.evaluate(() => document.head.querySelectorAll("script#head-counter").length),
          ).toBe(1)
          expect(
            await page.evaluate(() => document.head.querySelectorAll("[data-gatsby-head]").length),
          ).toBeGreaterThan(3)
          // nothing ran again after hydration (the server elements were adopted)
          await page.waitForTimeout(100)
          expect(await runs()).toEqual(expectedRuns)
        }
        expect(errors).toEqual([])
        await page.close()
      })

      it("shows the 404 page of the URL's section (notFoundPages)", async () => {
        const { page, errors, response } = await load("/de/missing/")
        expect(response.status()).toBe(404)
        expect(await hydrated(page)).toBe(true)
        expect(await pathnameOf(page)).toBe("/de/missing/")
        await expect.poll(() => page.textContent("#nf-path")).toBe("/de/missing/")
        await expect.poll(() => page.textContent("#nf-prop-path")).toBe("/de/missing/")
        // hydrated with the 404 page's own URL, then switched to the real one: mounted once
        expect(await page.evaluate(() => (window as any).__nfMounts)).toBe(1)
        const state = await headState(page)
        expectCleanHead(state)
        expect(state.title).toBe("Nicht gefunden")
        expect(state.lang).toBe("de")
        expect(
          await page.evaluate(() => (window as any).___loader.isPageNotFound(location.pathname)),
        ).toBe(true)
        // client-side navigation to unknown URLs: the 404 page of their section, no reload
        await page.evaluate(() => ((window as any).__noReload = true))
        await page.click("#to-de-missing")
        await expect.poll(() => page.textContent("#nf-path")).toBe("/de/auch-weg/")
        // another URL: mounted anew (keyed by the URL, like Gatsby)
        expect(await page.evaluate(() => (window as any).__nfMounts)).toBe(2)
        expect(await pathnameOf(page)).toBe("/de/auch-weg/")
        expect((await headState(page)).title).toBe("Nicht gefunden")
        await page.evaluate(() => (window as any).___navigate("/about/"))
        await expect.poll(async () => (await headState(page)).title).toBe(`About | ${SITE_TITLE}`)
        await page.evaluate(() => (window as any).___navigate("/de/x/"))
        await expect.poll(() => page.textContent("#nf-path")).toBe("/de/x/")
        expect(await page.textContent("h1")).toBe("Seite nicht gefunden")
        expect((await headState(page)).lang).toBe("de")
        await page.click("#to-en-missing")
        await expect.poll(async () => (await headState(page)).title).toBe("Not found")
        expect(await page.textContent("h1")).toBe("Not found")
        expect(await pathnameOf(page)).toBe("/gone/")
        expect((await headState(page)).lang).not.toBe("de")
        expectCleanHead(await headState(page))
        expect(await page.evaluate(() => (window as any).__noReload)).toBe(true)
        expect(without404(errors)).toEqual([])
        await page.close()
      })

      it("switches to the section's 404 page when a host serves only 404.html", async () => {
        const { page, errors } = await newPage(browser, { warnings: true })
        await page.route("**/de/only-root/", (route: any) =>
          route.fulfill({ status: 404, contentType: "text/html", body: read("404.html") }),
        )
        await page.goto(url("/de/only-root/"))
        await page.waitForFunction(() => (window as any).__initialClientRender === true)
        expect(await hydrated(page)).toBe(true)
        await expect.poll(() => page.textContent("h1")).toBe("Seite nicht gefunden")
        await expect.poll(() => page.textContent("#nf-path")).toBe("/de/only-root/")
        await expect.poll(async () => (await headState(page)).title).toBe("Nicht gefunden")
        expect(await pathnameOf(page)).toBe("/de/only-root/")
        expect((await headState(page)).lang).toBe("de")
        expectCleanHead(await headState(page))
        expect(without404(errors)).toEqual([])
        await page.close()
      })

      it("renders a client-only route a host answered with 404.html", async () => {
        const { page, errors } = await newPage(browser, { warnings: true })
        await page.route("**/app/via-404/", (route: any) =>
          route.fulfill({ status: 404, contentType: "text/html", body: read("404.html") }),
        )
        await page.goto(url("/app/via-404/"))
        await page.waitForFunction(() => (window as any).__initialClientRender === true)
        await expect.poll(async () => (await headState(page)).title).toBe("App: via-404")
        expect(await hydrated(page)).toBe(true)
        expect(await page.textContent("#splat")).toBe("via-404")
        expect(await pathnameOf(page)).toBe("/app/via-404/")
        expect(without404(errors)).toEqual([])
        await page.close()
      })

      it("passes React's errors to onCaughtError / onUncaughtError (React 19 only)", async () => {
        const { page, errors } = await load("/errors/")
        await page.click("#throw-caught")
        expect(await page.textContent("#caught")).toBe("caught: caught render error")
        await page.click("#throw-uncaught")
        // an error outside of any boundary unmounts the app
        await page.waitForSelector("main", { state: "detached" })
        const reported = await page.evaluate(() => {
          const w = window as any
          return { caught: w.__caughtErrors, uncaught: w.__uncaughtErrors }
        })
        if (major === 18) {
          // react-dom 18 has no such root options: it logs and rethrows the errors itself
          expect(reported).toEqual({ caught: undefined, uncaught: undefined })
          expect(errors.some((e) => e.includes("uncaught render error"))).toBe(true)
        } else {
          expect(reported).toEqual({
            caught: [{ message: "caught render error", componentStack: true, errorBoundary: true }],
            uncaught: [
              { message: "uncaught render error", componentStack: true, errorBoundary: false },
            ],
          })
          // like Gatsby: the uncaught error is logged, the caught one is left to the API
          expect(errors).toEqual([expect.stringMatching(/^error: Uncaught error: /)])
        }
        await page.close()
      })
    })
  })

  describe("in develop", () => {
    let child: ChildProcess
    const base = `http://localhost:${develop}`
    beforeAll(async () => {
      child = spawn(process.execPath, [bin, "develop", "-p", String(develop)], {
        cwd: site,
        stdio: "pipe",
      })
      await waitForOutput(child, "/___graphql", "dev server")
    })
    afterAll(() => stopProcess(child))

    it("server-renders the Head into <head>", async () => {
      const html = await (await fetch(`${base}/about/`)).text()
      const { head, body } = split(html)
      expect(head).toMatch(new RegExp(`<title[^>]*>${escapeRe(`About | ${SITE_TITLE}`)}</title>`))
      expect(body).not.toMatch(/<title[\s>]/)
      expect(html).toMatch(/<html[^>]* lang="fr"/)
      expect(head).toContain('<meta name="from-ssr" content="onRenderBody"/>')
      expect(html).toContain('id="hydration-probe"')
      // wrapRootElement and onRenderBody get the same pathname (the page path), also when a
      // matchPath page is requested under another URL
      const app = split(await (await fetch(`${base}/app/some%20thing`)).text()).head
      expect(app).toMatch(/<meta name="wrap-root-pathname" content="\/app\/\[\.\.\.\]\/?"\/>/)
      const unicode = Buffer.from(await (await fetch(`${base}/unicode/`)).arrayBuffer())
      expect(unicode.includes(0)).toBe(false)
      expect(unicode.toString("utf8")).toMatch(UNICODE_TAIL)
    })

    it("redirects to the trailingSlash form of existing pages, keeping the query", async () => {
      const get = (p: string) => fetch(`${base}${p}`, { redirect: "manual" })
      const about = await get("/about?x=1")
      expect(about.status).toBe(301)
      expect(about.headers.get("location")).toBe("/about/?x=1")
      expect((await get("/about/")).status).toBe(200)
      // no page there: no redirect, the 404 page is rendered
      expect((await get("/does-not-exist")).status).toBe(404)
    })

    it("renders the 404 page of the URL's section (notFoundPages)", async () => {
      const get = async (p: string) => {
        const res = await fetch(`${base}${p}`, {
          headers: { accept: "text/html" },
          redirect: "manual",
        })
        return { status: res.status, html: await res.text() }
      }
      const de = await get("/de/does-not-exist/")
      expect(de.status).toBe(404)
      expect(de.html).toContain("<h1>Seite nicht gefunden</h1>")
      // rendered for the requested URL
      expect(de.html).toContain('<p id="nf-prop-path">/de/does-not-exist/</p>')
      expect(split(de.html).head).toMatch(/<title[^>]*>Nicht gefunden<\/title>/)
      expect(de.html).toMatch(/<html[^>]* lang="de"/)
      // no page there: no trailingSlash redirect
      const bare = await get("/de/does-not-exist")
      expect(bare.status).toBe(404)
      expect(bare.html).toContain("<h1>Seite nicht gefunden</h1>")
      const en = await get("/does-not-exist/")
      expect(en.status).toBe(404)
      expect(en.html).toContain("<h1>Not found</h1>")
      expect(en.html).not.toContain("Seite nicht gefunden")
      expect((await fetch(`${base}/page-data/de/does-not-exist/page-data.json`)).status).toBe(404)
      const pageData = await fetch(`${base}/page-data/de/404.html/page-data.json`)
      expect(pageData.status).toBe(200)
      expect((await pageData.json()).path).toBe("/de/404.html")
    })

    it.skipIf(!chromium)("hydrates and updates the Head without warnings", async () => {
      const browser = await chromium.launch()
      try {
        const { page, errors } = await newPage(browser, { warnings: true })
        await page.goto(`${base}/`)
        await page.waitForFunction(() => (window as any).__initialClientRender === true)
        expect(await hydrated(page)).toBe(true)
        expectCleanHead(await headState(page))
        await page.click("#to-about")
        await expect.poll(async () => (await headState(page)).title).toBe(`About | ${SITE_TITLE}`)
        expect((await headState(page)).lang).toBe("fr")
        await page.goBack()
        await expect.poll(async () => (await headState(page)).title).toBe(`Home | ${SITE_TITLE}`)
        expectCleanHead(await headState(page))
        // a full load of a page with a Head
        await page.goto(`${base}/about/`)
        await page.waitForFunction(() => (window as any).__initialClientRender === true)
        expect(await hydrated(page)).toBe(true)
        expectCleanHead(await headState(page))
        expect(errors).toEqual([])
        // a full load of an unknown URL of the /de section, then a client-side navigation to one
        const missing = await page.goto(`${base}/de/missing/`)
        expect(missing.status()).toBe(404)
        await page.waitForFunction(() => (window as any).__initialClientRender === true)
        expect(await hydrated(page)).toBe(true)
        await expect.poll(() => page.textContent("#nf-path")).toBe("/de/missing/")
        expect(await page.textContent("#nf-prop-path")).toBe("/de/missing/")
        let state = await headState(page)
        expectCleanHead(state)
        expect(state.title).toBe("Nicht gefunden")
        expect(state.lang).toBe("de")
        await page.evaluate(() => (window as any).___navigate("/about/"))
        await expect.poll(async () => (await headState(page)).title).toBe(`About | ${SITE_TITLE}`)
        await page.evaluate(() => (window as any).___navigate("/de/x/"))
        await expect.poll(() => page.textContent("#nf-path")).toBe("/de/x/")
        state = await headState(page)
        expect(state.title).toBe("Nicht gefunden")
        expect(state.lang).toBe("de")
        expect(await page.textContent("h1")).toBe("Seite nicht gefunden")
        expect(await pathnameOf(page)).toBe("/de/x/")
        expect(without404(errors)).toEqual([])
      } finally {
        await browser.close()
      }
    })
  })
})
