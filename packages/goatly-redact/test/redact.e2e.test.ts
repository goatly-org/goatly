import fs from "node:fs"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  chromium,
  coreBin,
  fixture,
  newPage,
  stopProcess,
  waitForOutput,
  freePort,
} from "./e2e-helpers"

/**
 * A site (test/fixtures/redact) built, served and developed with TanStack Redact in place of React:
 * the site has no react/react-dom, only @tanstack/redact.
 */

const bin = coreBin
const site = fixture
const SITE_TITLE = "Redact fixture"
const serve = await freePort()
const develop = await freePort()

/** the last span of the unicode page (adjacent text is separated with `<!-- -->`) */
const UNICODE_TAIL = /✓✓✓ <!-- -->2999<!-- --> 日本語<\/span><\/main>/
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

describe("e2e: Redact", () => {
  let expected: string
  const read = (p: string) => fs.readFileSync(path.join(site, "public", p), "utf8")

  beforeAll(async () => {
    // the React version Redact implements (`React.version`)
    expected = (await import("@tanstack/redact")).version
    fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
    fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
    execFileSync(process.execPath, [bin, "build"], {
      cwd: site,
      stdio: "pipe",
      env: { ...process.env, GOATLY_SILENT: "1" },
    })
  })
  it("renders with Redact on the server and in the browser bundle, without React", () => {
    // the site has no React: every `react` import is Redact
    const pkg = JSON.parse(fs.readFileSync(path.join(site, "package.json"), "utf8"))
    expect(Object.keys(pkg.dependencies)).toEqual(["@goatly/redact", "@tanstack/redact", "gatsby"])
    for (const name of ["react", "react-dom"])
      expect(fs.existsSync(path.join(site, "node_modules", name)), name).toBe(false)
    expect(read("index.html")).toContain(`<p id="react-version-ssr">${expected}</p>`)
    const assets = path.join(site, "public/assets")
    const js = fs
      .readdirSync(assets)
      .filter((f) => f.endsWith(".js"))
      .map((f) => fs.readFileSync(path.join(assets, f), "utf8"))
      .join("\n")
    expect(js).toMatch(new RegExp(`[\`"']${escapeRe(expected)}[\`"']`))
    // Redact's hydration error, not React DOM's (which links to react.dev/errors)
    expect(js).toContain("Hydration mismatch.")
    expect(js).not.toContain("react.dev/errors")
    // the SSR bundle contains Redact instead of importing react/react-dom
    const ssr = fs
      .readdirSync(path.join(site, ".cache/page-ssr"), { recursive: true })
      .filter((f) => String(f).endsWith(".mjs"))
      .map((f) => fs.readFileSync(path.join(site, ".cache/page-ssr", String(f)), "utf8"))
      .join("\n")
    expect(ssr).not.toMatch(/from ["']react(-dom)?(\/[^"']*)?["']/)
    expect(ssr).toContain("BOUNDARY_REVEAL_RUNTIME")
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
  })

  it("puts scripts and styles of the Head export into <head> too", () => {
    const { head, body } = split(read("head-extras/index.html"))
    const jsonLd = /<script type="application\/ld\+json"[^>]*>(.*?)<\/script>/.exec(head)
    expect(jsonLd).not.toBeNull()
    // script text is not HTML-escaped: valid JSON
    expect(JSON.parse(jsonLd![1]!).name).toBe('Redact <site> & "co"')
    // `</script` and `<!--` in script text are escaped
    // `</script` is escaped, `<!--` is not (Redact writes `<\!--`, which is not valid outside strings)
    expect(head).toContain('window.__close="<\\/script>";window.__comment="<!-- c -->"')
    expect(body).not.toContain("head-counter")
    // resources of the Head export are written like the page's (Redact adopts them)
    expect(head).toContain('<link rel="stylesheet" href="/head.css" data-precedence="default"/>')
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
    // html.js gets the page markup, and the comments it renders are kept
    expect(head).toContain('<meta name="body-has-markup" content="true"/>')
    expect(head).toContain(
      '<noscript id="html-comments"><!--googleoff: all-->kept<!--googleon: all--></noscript>',
    )
    // no empty attributes from Link's active props
    expect(read("index.html")).not.toMatch(/ (style|class)=""/)
    // a <link> rendered at the start of the page goes into <head>, like React 19 hoists it
    // (@goatly/redact's patch; the page markup starts after it)
    expect(split(read("index.html")).head).toContain(
      '<link rel="preconnect" href="https://fonts.example.com"/>',
    )
    expect(read("index.html")).toContain('<div id="___gatsby"><div class="theme">')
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
    expect(pageData.staticQueryHashes).toHaveLength(1)
    expect(
      fs.existsSync(
        path.join(site, "public/page-data/sq/d", `${pageData.staticQueryHashes[0]}.json`),
      ),
    ).toBe(true)
    expect(read("index.html")).toContain("Hi from the header")
  })

  it("does not server-render Script components and builds client-only routes", () => {
    const html = read("scripts/index.html")
    for (const id of ["redact-post-hydrate", "redact-idle", "redact-html"])
      expect(html).not.toContain(id)
    expect(JSON.parse(read("page-data/app/[...]/page-data.json")).matchPath).toBe("/app/*")
  })

  it("renders React.lazy inside Suspense in place (no streaming instructions)", () => {
    const html = read("lazy/index.html")
    expect(html).toContain('<section id="lazy-panel">')
    expect(html).toMatch(/Clicked <!-- -->0<!-- --> times/)
    // a resolved boundary: Redact's markers around the content, no fallback, no reveal script
    expect(html).toMatch(/<!--\$\d+--><section id="lazy-panel">/)
    expect(html).not.toContain("lazy-fallback")
    expect(html).not.toContain('<div hidden id="S:')
    expect(html).not.toContain("$RC")
    // the stylesheet of the suspended content goes into <head>
    const { head, body } = split(html)
    expect(head).toMatch(/<link rel="stylesheet" href="\/lazy.css" data-precedence="default"\/>/)
    expect(body).not.toContain("lazy.css")
    expect(html).not.toContain("$RL")
  })

  it("keeps the state of a boundary's ancestors while it suspends (a cache in useState)", () => {
    const html = read("suspense-data/index.html")
    expect(html).toMatch(/<!--\$\d+--><p id="greeting">Hello from a suspense cache<\/p><!--\/\$-->/)
    expect(html).not.toContain("greeting-fallback")
    expect(html).not.toContain("$RC")
  })

  it("writes what React writes where Redact 0.3 differs (@goatly/redact's patches)", () => {
    const html = read("redact-fixes/index.html")
    // javascript: URLs are blocked
    expect(html).toContain(
      `href="javascript:throw new Error('React has blocked a javascript: URL as a security precaution.')"`,
    )
    expect(html).not.toContain("__jsUrlRan")
    // SVG attribute names
    for (const attr of [
      'stop-color="rgb(255, 0, 0)"',
      'stop-opacity="0.5"',
      'clipPathUnits="objectBoundingBox"',
      'font-size="12"',
      'text-anchor="middle"',
      'xlink:href="#dot"',
      'xmlns:xlink="http://www.w3.org/1999/xlink"',
    ])
      expect(html).toContain(attr)
    // CSS custom properties keep their numbers; empty values are left out
    expect(html).toMatch(/id="css-var" style="--goatly-n:2;opacity:1;?"/)
    // <!-- in inline scripts as written, and a literal <\!-- too
    expect(html).toContain('window.__comment="<!-- c -->";window.__literal="<\\!--"')
  })

  it("writes complete UTF-8 markup", () => {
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

  describe.skipIf(!chromium)("in the browser (goatly serve)", () => {
    let server: ChildProcess
    let browser: any
    const url = (p: string) => `http://127.0.0.1:${serve}${p}`

    beforeAll(async () => {
      server = spawn(process.execPath, [bin, "serve", "-p", String(serve), "-H", "127.0.0.1"], {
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
      // like Gatsby: onRouteUpdate in the commit of the new page, before its effects;
      // onInitialClientRender, and the focus after a navigation, after them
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
      expect(await page.isVisible("[data-testid=header]")).toBe(true)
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

    it("hydrates React.lazy content inside Suspense", async () => {
      const { page, errors } = await load("/lazy/")
      const panel = await page.evaluate(() => {
        const w = window as any
        w.__panel = document.getElementById("lazy-panel")
        return !!w.__panel
      })
      expect(panel).toBe(true)
      await page.click("#lazy-button")
      await expect.poll(() => page.textContent("#lazy-button")).toBe("Clicked 1 times")
      // the server-rendered panel was adopted, not replaced
      expect(
        await page.evaluate(
          () => (window as any).__panel === document.getElementById("lazy-panel"),
        ),
      ).toBe(true)
      expect(await page.isVisible("#lazy-fallback")).toBe(false)
      expect(
        await page.evaluate(
          () => getComputedStyle(document.getElementById("lazy-panel")!).borderLeftColor,
        ),
      ).toBe("rgb(4, 5, 6)")
      expect(
        await page.evaluate(
          () => document.querySelectorAll('link[rel="stylesheet"][href="/lazy.css"]').length,
        ),
      ).toBe(1)
      expect(errors).toEqual([])
      await page.close()
    })

    it("hydrates suspended content whose cache lives in component state", async () => {
      const { page, errors } = await load("/suspense-data/")
      expect(await hydrated(page)).toBe(true)
      await expect.poll(() => page.textContent("#greeting")).toBe("Hello from a suspense cache")
      expect(await page.isVisible("#greeting-fallback")).toBe(false)
      expect(errors).toEqual([])
      await page.close()
    })

    it("hydrates and client-renders the patched attributes and scripts", async () => {
      const XLINK = "http://www.w3.org/1999/xlink"
      const state = (page: any) =>
        page.evaluate((xlink: string) => {
          const w = window as any
          return {
            href: document.getElementById("js-url")!.getAttribute("href"),
            stop: getComputedStyle(document.getElementById("stop")!).stopColor,
            fontSize: getComputedStyle(document.getElementById("svg-text")!).fontSize,
            use: document.getElementById("use")!.getAttributeNS(xlink, "href"),
            cssVar: document.getElementById("css-var")!.style.getPropertyValue("--goatly-n"),
            comment: w.__comment,
            runs: w.__fixRuns,
          }
        }, XLINK)
      const blocked =
        "javascript:throw new Error('React has blocked a javascript: URL as a security precaution.')"
      // a full load: hydrated, the script ran once (it is parsed with the page)
      let { page, errors } = await load("/redact-fixes/")
      expect(await hydrated(page)).toBe(true)
      expect(await state(page)).toEqual({
        href: blocked,
        stop: "rgb(255, 0, 0)",
        fontSize: "12px",
        use: "#dot",
        cssVar: "2",
        comment: "<!-- c -->",
        runs: 1,
      })
      expect(errors).toEqual([])
      await page.close()
      // rendered by Redact in the browser (client-side navigation): the same, and the script does not run
      ;({ page, errors } = await load("/"))
      await page.click("#to-fixes")
      await page.waitForSelector("#css-var")
      expect(await state(page)).toEqual({
        href: blocked,
        stop: "rgb(255, 0, 0)",
        fontSize: "12px",
        use: "#dot",
        cssVar: "2",
        comment: undefined,
        runs: undefined,
      })
      expect(errors).toEqual([])
      await page.close()
    })

    it("runs Script components once per session", async () => {
      const { page, errors } = await load("/scripts/")
      await expect.poll(() => page.textContent("#post-hydrate-target")).toBe("post-hydrate ran")
      await expect.poll(() => page.textContent("#idle-target")).toBe("idle ran")
      await expect.poll(() => page.textContent("#html-target")).toBe("dangerouslySetInnerHTML ran")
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
      const expectedRuns = [1, 1, 1, "</script>", "Q&amp;A"]
      expect(await runs()).toEqual(expectedRuns)
      expect(await page.evaluate(() => (window as any).__comment)).toBe("<!-- c -->")
      const jsonLd = await page.evaluate(
        () => document.querySelector('script[type="application/ld+json"]')!.textContent,
      )
      expect(JSON.parse(jsonLd!).name).toBe('Redact <site> & "co"')
      // the Head export's resource is kept and applies
      expect(
        await page.evaluate(() => getComputedStyle(document.querySelector("h1")!).letterSpacing),
      ).toBe("3px")
      expect(
        await page.evaluate(() => document.head.querySelectorAll('link[href="/head.css"]').length),
      ).toBe(1)
      // (after the global stylesheet with the same specificity, like Gatsby 5)
      expect(await page.evaluate(() => getComputedStyle(document.querySelector("h1")!).color)).toBe(
        "rgb(1, 2, 3)",
      )
      expect(
        await page.evaluate(() => document.head.querySelectorAll("script#head-counter").length),
      ).toBe(1)
      expect(
        await page.evaluate(() => document.head.querySelectorAll("[data-gatsby-head]").length),
      ).toBeGreaterThan(3)
      // nothing ran again after hydration (the server elements were adopted)
      await page.waitForTimeout(100)
      expect(await runs()).toEqual(expectedRuns)
      expect(errors).toEqual([])
      await page.close()
    })

    it("passes errors to onCaughtError / onUncaughtError (Redact's root options)", async () => {
      const { page, errors } = await load("/errors/")
      await page.click("#throw-caught")
      expect(await page.textContent("#caught")).toBe("caught: caught render error")
      await page.click("#throw-uncaught")
      // an error outside of any boundary unmounts the app
      await page.waitForSelector("main", { state: "detached" })
      expect(
        await page.evaluate(() => {
          const w = window as any
          return { caught: w.__caughtErrors, uncaught: w.__uncaughtErrors }
        }),
      ).toEqual({
        caught: [{ message: "caught render error", componentStack: true, errorBoundary: true }],
        uncaught: [
          { message: "uncaught render error", componentStack: true, errorBoundary: false },
        ],
      })
      // like Gatsby: the uncaught error is logged, the caught one is left to the API
      expect(errors).toEqual([expect.stringMatching(/^error: Uncaught error: /)])
      await page.close()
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

    it("server-renders with @goatly/redact's patches of Redact (Node's module hooks)", async () => {
      const html = await (await fetch(`${base}/redact-fixes/`)).text()
      expect(html).toContain("React has blocked a javascript: URL")
      expect(html).toContain('stop-color="rgb(255, 0, 0)"')
      expect(html).toContain('xlink:href="#dot"')
      expect(html).toMatch(/id="css-var" style="--goatly-n:2;opacity:1;?"/)
      expect(html).toContain('window.__comment="<!-- c -->"')
    })

    it("server-renders the CSS of a page on its first request (no flash of unstyled content)", async () => {
      // (keep it the only request of this page – in develop and before it: the test only checks
      // the first render while the page's component and its lazy component are not loaded yet)
      const { head, body } = split(await (await fetch(`${base}/page-css/`)).text())
      expect(head).toMatch(/<style[^>]* data-vite-dev-id="[^"]*page-css\.css">[^<]*rgb\(1, 2, 3\)/)
      expect(head).toMatch(
        /<style[^>]* data-vite-dev-id="[^"]*page-css\.module\.css">[^<]*rgb\(9, 8, 7\)/,
      )
      // the CSS of a component the page imports lazily, rendered on the server
      expect(body).toContain('class="lazy-styled"')
      expect(head).toMatch(
        /<style[^>]* data-vite-dev-id="[^"]*lazy-styled\.css">[^<]*rgb\(4, 5, 6\)/,
      )
      expect(head).toMatch(/<style[^>]* data-vite-dev-id="[^"]*global\.css">/)
      expect(head).not.toContain("goatly-develop-css")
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
      } finally {
        await browser.close()
      }
    })
  })
})
