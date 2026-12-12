import fs from "node:fs"
import path from "node:path"
import { spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  chromium,
  coreBin,
  execFile,
  fixture,
  newPage,
  stopProcess,
  waitForOutput,
} from "./e2e-helpers"

/**
 * A site (test/fixtures/preact) built and served with Preact in place of React: the site has no
 * react/react-dom, only preact and preact-render-to-string.
 */

const site = fixture
const SITE_TITLE = "Preact fixture"
// (goatly-redact's tests use 8464 and 8465, test/develop.e2e.test.ts 8467)
const serve = 8466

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

/** How many times onRouteUpdate ran. */
const routeUpdates = (page: any): Promise<number> =>
  page.evaluate(() => (window as any).__routeUpdates)

/**
 * Waits until the effects of the `count`th page ran (counted by the fixture's wrapPageElement): the
 * navigation is complete then. Preact runs effects after the next frame, and a navigation that starts
 * before replaces the history entry (like a redirect from a page's effect), so a test waits for it
 * before it navigates again.
 */
const pageEffects = (page: any, count: number) =>
  expect.poll(() => page.evaluate(() => (window as any).__pageEffects)).toBe(count)

/** the server-rendered DOM survived hydration */
const hydrated = (page: any) =>
  page.evaluate(() => {
    const w = window as any
    return !!w.__ssrNode?.isConnected && w.__ssrNode === document.getElementById("ssr-marker")
  })

describe("e2e: Preact", () => {
  let version: string
  const read = (p: string) => fs.readFileSync(path.join(site, "public", p), "utf8")

  beforeAll(async () => {
    // the React version preact/compat reports (`React.version`)
    version = ((await import("preact/compat")) as unknown as { version: string }).version
    fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
    fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
    execFile(process.execPath, [coreBin, "build"], {
      cwd: site,
      env: { ...process.env, GOATLY_SILENT: "1" },
    })
  })

  it("renders with Preact on the server and in the browser bundle, without React", () => {
    // the site has no React: every `react` import is preact/compat
    const pkg = JSON.parse(fs.readFileSync(path.join(site, "package.json"), "utf8"))
    expect(Object.keys(pkg.dependencies)).toEqual([
      "@goatly/preact",
      "gatsby",
      "preact",
      "preact-render-to-string",
    ])
    for (const name of ["react", "react-dom"])
      expect(fs.existsSync(path.join(site, "node_modules", name)), name).toBe(false)
    expect(read("index.html")).toContain(`<p id="react-version-ssr">${version}</p>`)
    const assets = path.join(site, "public/assets")
    const js = fs
      .readdirSync(assets)
      .filter((f) => f.endsWith(".js"))
      .map((f) => fs.readFileSync(path.join(assets, f), "utf8"))
      .join("\n")
    expect(js).toMatch(new RegExp(`[\`"']${escapeRe(version)}[\`"']`))
    // React DOM's error messages link to react.dev
    expect(js).not.toContain("react.dev/errors")
    // the SSR bundle contains Preact instead of importing react/react-dom
    const ssr = fs
      .readdirSync(path.join(site, ".cache/page-ssr"), { recursive: true })
      .filter((f) => String(f).endsWith(".mjs"))
      .map((f) => fs.readFileSync(path.join(site, ".cache/page-ssr", String(f)), "utf8"))
      .join("\n")
    expect(ssr).not.toMatch(/from ["'](react(-dom)?|preact)(\/[^"']*)?["']/)
    expect(ssr).toContain("renderToStringAsync")
  })

  it("puts the Head export into <head>", () => {
    const titles: Record<string, string> = {
      "index.html": `Home | ${SITE_TITLE}`,
      "about/index.html": `About | ${SITE_TITLE}`,
      "head-only-sq/index.html": "SQ https://example.com",
      "head-extras/index.html": `Extras | ${SITE_TITLE}`,
      "404.html": "Not found",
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
    // wrapRootElement's context reaches the Head
    expect(split(read("index.html")).head).toMatch(/<meta name="root-ctx" content="root-ctx"/)
  })

  it("writes the text of scripts and styles as source text", () => {
    const { head, body } = split(read("head-extras/index.html"))
    const jsonLd = /<script type="application\/ld\+json"[^>]*>(.*?)<\/script>/.exec(head)
    expect(jsonLd).not.toBeNull()
    // not HTML-escaped: valid JSON
    expect(JSON.parse(jsonLd![1]!).name).toBe('Preact <site> & "co"')
    // `</script` is escaped, `<!--` is not
    expect(head).toContain('window.__close="<\\/script>";window.__comment="<!-- c -->"')
    // dangerouslySetInnerHTML as it is
    expect(head).toContain('window.__amp="Q&amp;A"')
    expect(head).toContain('<style data-gatsby-head="true">main>h1{color:rgb(1, 2, 3)}</style>')
    expect(body).not.toContain("head-counter")
    // `>` in an attribute value, escaped for core's parser of the Head markup
    expect(head).toContain('<meta name="arrow" content="a &gt; b" data-gatsby-head="true"/>')
    // duplicate ids: the last element wins (like Gatsby)
    expect(head.match(/<meta id="dup"[^>]*>/g)).toEqual([
      '<meta id="dup" name="dup" content="b" data-gatsby-head="true"/>',
    ])
    // in the page and in html.js (onRenderBody) too
    const home = read("index.html")
    const pageJson = /<script id="page-json" type="application\/json">(.*?)<\/script>/.exec(home)
    expect(JSON.parse(pageJson![1]!).name).toBe('Preact <site> & "co"')
    const ssrJson = /<script id="ssr-json" type="application\/json">(.*?)<\/script>/.exec(home)
    expect(JSON.parse(ssrJson![1]!)).toEqual({ from: "onRenderBody", q: "a&b" })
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
    // html.js gets the page markup, and the comments it renders are kept
    expect(head).toContain('<meta name="body-has-markup" content="true"/>')
    expect(head).toContain(
      '<noscript id="html-comments"><!--googleoff: all-->kept<!--googleon: all--></noscript>',
    )
    // no empty attributes from Link's active props
    expect(read("index.html")).not.toMatch(/ (style|class)=""/)
    expect(read("index.html")).toContain('<div id="___gatsby"><div class="theme">')
    expect(head).toContain('<link rel="icon" href="/icon.svg"/>')
    expect(head).toContain('<meta name="from-ssr" content="onRenderBody"/>')
    expect(head).toContain('<noscript id="custom-html">')
    expect(html).toMatch(/<body[^>]*><div id="pre-body"><\/div>/)
    expect(html).toContain('id="hydration-probe"')
    expect(body).toContain('data-testid="page-wrapper" data-path="/about/"')
    expect(read("index.html")).toContain("Hi from the header")
  })

  it("records static queries used only by the Head", () => {
    const pageData = JSON.parse(read("page-data/head-only-sq/page-data.json"))
    expect(pageData.staticQueryHashes).toHaveLength(1)
    expect(
      fs.existsSync(
        path.join(site, "public/page-data/sq/d", `${pageData.staticQueryHashes[0]}.json`),
      ),
    ).toBe(true)
    expect(JSON.parse(read("page-data/app/[...]/page-data.json")).matchPath).toBe("/app/*")
  })

  it("renders React.lazy and suspending data inside Suspense in place", () => {
    const lazy = read("lazy/index.html")
    // a resolved boundary: Preact's markers around the content, no fallback
    expect(lazy).toMatch(/<!--\$s--><section id="lazy-panel">/)
    expect(lazy).toContain("Clicked 0 times")
    expect(lazy).not.toContain("lazy-fallback")
    expect(read("suspense-data/index.html")).toContain(
      '<!--$s--><p id="greeting">Hello from a suspense cache</p><!--/$s-->',
    )
    expect(read("suspense-data/index.html")).not.toContain("greeting-fallback")
  })

  it("writes ids of useId that hydration can match", () => {
    const html = read("index.html")
    const id = /<label for="([^"]+)">Name<\/label><input id="([^"]+)"\/>/.exec(html)
    expect(id).not.toBeNull()
    expect(id![1]).toBe(id![2])
  })

  describe.skipIf(!chromium)("in the browser (goatly serve)", () => {
    let server: ChildProcess
    let browser: any
    const url = (p: string) => `http://127.0.0.1:${serve}${p}`

    beforeAll(async () => {
      server = spawn(process.execPath, [coreBin, "serve", "-p", String(serve), "-H", "127.0.0.1"], {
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
        .toBe(`${version}/${version}`)
      const state = await headState(page)
      expectCleanHead(state)
      expect(state.title).toBe(`Home | ${SITE_TITLE}`)
      expect(state.description).toBe("Home page")
      expect(state.canonical).toBe(1)
      // useId: the same id on the server and in the browser
      const ids = await page.evaluate(() => [
        document.querySelector("label")!.htmlFor,
        document.querySelector("main input")!.id,
      ])
      expect(ids[0]).toBe(ids[1])
      expect(ids[0]).not.toBe("")
      await page.click("#counter")
      await page.click("#counter")
      await expect.poll(() => page.textContent("#counter")).toBe("Count: 2")
      expect(errors).toEqual([])
      await page.close()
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
      await pageEffects(page, 2)
      // (the first page's onRouteUpdate, then the navigation's)
      expect(await routeUpdates(page)).toBe(2)
      const w = await page.evaluate(() => {
        const w = window as any
        return { title: w.__titleAtRouteUpdate, noReload: w.__noReload }
      })
      expect(w).toEqual({ title: `About | ${SITE_TITLE}`, noReload: true })
      // like Gatsby (and goatly with react-dom): onRouteUpdate in the commit of the new page, before
      // its effects; onInitialClientRender, and the focus after a navigation, after them
      await expect
        .poll(() => page.evaluate(() => (window as any).__order))
        .toEqual([
          "onRouteUpdate",
          "home effect",
          "after page effect",
          "onInitialClientRender",
          "onRouteUpdate",
          "about effect",
          "focus",
        ])
      await expect.poll(() => page.textContent("#gatsby-announcer")).toBe("Navigated to About")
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
      // wrapRootElement ran once (hydration), not again on each navigation
      expect(await page.evaluate(() => (window as any).__wrapRootCalls)).toBe(1)
      expect(errors).toEqual([])
      await page.close()
    })

    // Preact re-renders the page (a context consumer below wrapRootElement) in a later pass than
    // the root: the runtime scrolls once the new page is in the document all the same
    it("scrolls to the hash target on navigation and restores the position on back", async () => {
      const { page, errors } = await load("/")
      await page.setViewportSize({ width: 800, height: 600 })
      await page.click("#to-long-hash")
      await page.waitForURL(url("/long/#target"))
      await pageEffects(page, 2)
      await expect
        .poll(() =>
          page.evaluate(() =>
            Math.abs(Math.round(document.getElementById("target")!.getBoundingClientRect().top)),
          ),
        )
        .toBe(0)
      await page.evaluate(() => window.scrollTo(0, 4000))
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(4000)
      // (a navigation without scrolling the link into view)
      await page.evaluate(() => (window as any).___navigate("/"))
      await pageEffects(page, 3)
      expect(await page.evaluate(() => window.scrollY)).toBe(0)
      await page.goBack()
      await page.waitForURL(url("/long/#target"))
      await pageEffects(page, 4)
      expect(await page.evaluate(() => window.scrollY)).toBe(4000)
      expect(await routeUpdates(page)).toBe(4)
      expect(errors).toEqual([])
      await page.close()
    })

    it("captures the new page of a view transition rendered and scrolled (viewTransitions: true)", async () => {
      const { page, errors } = await newPage(browser, { warnings: true })
      // what the document shows when each transition's update is done: the browser captures it
      await page.addInitScript(() => {
        const w = window as any
        const start = document.startViewTransition.bind(document)
        w.__viewTransitions = []
        document.startViewTransition = ((arg: any) => {
          const transition = start(arg)
          const record: Record<string, unknown> = { types: Array.from(transition.types) }
          w.__viewTransitions.push(record)
          void transition.updateCallbackDone.then(() => {
            record.page = document.querySelector("h1")?.textContent
            record.scrollY = Math.round(window.scrollY)
            const target = document.getElementById("target")
            if (target) record.targetTop = Math.abs(Math.round(target.getBoundingClientRect().top))
          })
          return transition
        }) as typeof document.startViewTransition
      })
      await page.goto(url("/"))
      await page.waitForFunction(() => (window as any).__initialClientRender === true)
      await page.setViewportSize({ width: 800, height: 600 })
      const transitions = () => page.evaluate(() => (window as any).__viewTransitions)
      await page.click("#to-long-hash")
      await pageEffects(page, 2)
      const toLong = { types: ["forward"], page: "Long", targetTop: 0 }
      await expect.poll(transitions).toEqual([{ ...toLong, scrollY: expect.any(Number) }])
      await page.goBack()
      await pageEffects(page, 3)
      await expect.poll(transitions).toEqual([
        { ...toLong, scrollY: expect.any(Number) },
        { types: ["back"], page: "Home", scrollY: 0 },
      ])
      expect(errors).toEqual([])
      await page.close()
    })

    it("runs the scripts of the Head export once", async () => {
      const { page, errors } = await load("/head-extras/")
      const runs = () =>
        page.evaluate(() => {
          const w = window as any
          return {
            head: w.__headRuns,
            close: w.__closeRuns,
            amp: w.__ampRuns,
            text: [w.__close, w.__amp],
            scripts: document.head.querySelectorAll("script[data-gatsby-head]").length,
            arrow: document.head.querySelectorAll('meta[name="arrow"]').length,
          }
        })
      // the head sync took the server's elements as they are: equal to what the client rendered
      expect(await runs()).toEqual({
        head: 1,
        close: 1,
        amp: 1,
        text: ["</script>", "Q&amp;A"],
        scripts: 4,
        arrow: 1,
      })
      await page.click("#to-home")
      await expect.poll(async () => (await headState(page)).title).toBe(`Home | ${SITE_TITLE}`)
      expect(
        await page.evaluate(
          () => document.head.querySelectorAll("script[data-gatsby-head]").length,
        ),
      ).toBe(0)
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

    it("hydrates React.lazy content inside Suspense in place", async () => {
      const { page, errors } = await load("/lazy/")
      await page.evaluate(() => ((window as any).__panel = document.getElementById("lazy-panel")))
      await page.click("#lazy-button")
      await expect.poll(() => page.textContent("#lazy-button")).toBe("Clicked 1 times")
      // the server-rendered panel was adopted, not replaced
      expect(
        await page.evaluate(
          () => (window as any).__panel === document.getElementById("lazy-panel"),
        ),
      ).toBe(true)
      expect(await hydrated(page)).toBe(true)
      // and on client-side navigation
      await page.click("#to-home")
      await page.click("#to-lazy")
      await page.waitForSelector("#lazy-panel")
      expect(await page.locator("#lazy-panel").count()).toBe(1)
      expect(errors).toEqual([])
      await page.close()
    })

    it("hydrates data a component suspended on", async () => {
      const { page, errors } = await load("/suspense-data/")
      expect(await page.textContent("#greeting")).toBe("Hello from a suspense cache")
      expect(await hydrated(page)).toBe(true)
      expect(errors).toEqual([])
      await page.close()
    })

    it("runs class component lifecycles and error boundaries", async () => {
      const { page, errors } = await load("/class-components/")
      await expect.poll(() => page.textContent("#mounted")).toBe("mounted")
      await page.click("#throw")
      await expect.poll(() => page.textContent("#boundary")).toBe("Caught: boom")
      expect(await page.evaluate(() => (window as any).__caughtByBoundary)).toBe("boom")
      expect(errors).toEqual([])
      await page.close()
    })
  })
})
