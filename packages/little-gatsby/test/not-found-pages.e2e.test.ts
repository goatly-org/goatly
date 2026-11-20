import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { chromium, newPage, stopProcess, waitForOutput } from "./e2e-helpers"

/**
 * 404 pages of site sections (gatsby-config `notFoundPages`) with a pathPrefix and trailingSlash
 * "never": sections mapped to pages (two sharing one), a client-only route inside a section, and a
 * localized 404 page with the catch-all matchPath i18n plugins give it (gatsby-plugin-intl) – no
 * client-only route once it is a section's 404 page: unknown URLs get a 404, not a soft 200.
 */

const pkgDir = path.resolve(import.meta.dirname, "..")
const bin = path.join(pkgDir, "bin/little-gatsby.js")
const SERVE_PORT = 9371
const DEVELOP_PORT = 9372

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "not-found-pages-site", private: true, type: "module" }),
  "gatsby-config.mjs": `export default {
  pathPrefix: "/prefix",
  trailingSlash: "never",
  notFoundPages: { "/de": "/de/404", "/de-at": "/de/404", "/fr": "/fr/404" },
}
`,
  "gatsby-node.mjs": `import path from "node:path"
export const createPages = ({ actions }) => {
  // a localized 404 page as gatsby-plugin-intl creates it: with a catch-all matchPath
  actions.createPage({
    path: "/fr/404",
    matchPath: "/fr/*",
    component: path.resolve("src/templates/introuvable.tsx"),
  })
  // a content page, no 404 page
  actions.createPage({ path: "/blog/404", component: path.resolve("src/templates/post.tsx") })
}
`,
  // (the browser test waits for hydration)
  "gatsby-browser.js":
    "export const onInitialClientRender = () => {\n  window.__initialClientRender = true\n}\n",
  "src/templates/introuvable.tsx": `import type { HeadFC } from "gatsby"
export default function Introuvable() {
  return <h1>Page introuvable</h1>
}
export const Head: HeadFC = () => <title>Introuvable</title>
`,
  "src/templates/post.tsx":
    "export default function Post() { return <h1>HTTP 404 explained</h1> }\n",
  "src/pages/index.tsx": "export default function Index() { return <h1>Home</h1> }\n",
  "src/pages/404.tsx": `import type { HeadFC } from "gatsby"
export default function NotFound() {
  return <h1>Not found</h1>
}
export const Head: HeadFC = () => <title>Not found</title>
`,
  "src/pages/de/404.tsx": `import type { HeadFC, PageProps } from "gatsby"
export default function NichtGefunden({ location, path }: PageProps) {
  return (
    <main>
      <h1>Seite nicht gefunden</h1>
      <p id="nf-path">{location.pathname}</p>
      <p id="nf-prop-path">{path}</p>
    </main>
  )
}
export const Head: HeadFC = () => (
  <>
    <title>Nicht gefunden</title>
    <html lang="de" />
  </>
)
`,
  "src/pages/de/app/[...].tsx": `import type { PageProps } from "gatsby"
export default function DeApp({ params }: PageProps) {
  return (
    <>
      <h1>Client-only app</h1>
      <p id="splat">{params["*"]}</p>
    </>
  )
}
`,
}

function createSite(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-not-found-pages-"))
  fs.symlinkSync(
    fs.realpathSync(path.join(import.meta.dirname, "fixtures/kitchen-sink/node_modules")),
    path.join(dir, "node_modules"),
    "dir",
  )
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  return dir
}

/** which page a response shows */
function shown(body: string): string {
  if (body.includes("Seite nicht gefunden")) return "de"
  if (body.includes("Page introuvable")) return "fr"
  if (body.includes("<h1>Not found</h1>")) return "en"
  if (body.includes("HTTP 404 explained")) return "post"
  if (body.includes("Client-only app")) return "app"
  if (body.includes("<h1>Home</h1>")) return "home"
  if (body.trim() === "Not found") return "plain"
  return body.slice(0, 200)
}

/** `${status} ${page}` of each pathname */
async function answers(base: string, pathnames: string[], init?: RequestInit) {
  const entries = await Promise.all(
    pathnames.map(async (p) => {
      const res = await fetch(`${base}${p}`, { redirect: "manual", ...init })
      return [p, `${res.status} ${shown(await res.text())}`] as const
    }),
  )
  return Object.fromEntries(entries)
}

/** console errors apart from the 404 responses the browser reports (pages and page-data) */
const without404 = (errors: string[]) => errors.filter((e) => !e.includes("status of 404"))

describe("e2e: notFoundPages (pathPrefix, trailingSlash never, i18n catch-all 404 page)", () => {
  let dir: string
  const exists = (p: string) => fs.existsSync(path.join(dir, p))
  const readJson = (p: string) => JSON.parse(fs.readFileSync(path.join(dir, p), "utf8"))
  const read = (p: string) => fs.readFileSync(path.join(dir, "public", p), "utf8")

  beforeAll(() => {
    dir = createSite()
    execFileSync(process.execPath, [bin, "build", "--prefix-paths"], {
      cwd: dir,
      stdio: "pipe",
      env: { ...process.env, LITTLE_GATSBY_SILENT: "1" },
    })
  })
  afterAll(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  })

  describe("build", () => {
    it("copies each section's 404 page to <section>/404.html, not other pages named 404", () => {
      for (const file of [
        "404.html",
        "de/404.html",
        "de-at/404.html",
        "fr/404.html",
        "de/404/index.html",
        "fr/404/index.html",
        "blog/404/index.html",
      ])
        expect(exists(`public/${file}`), file).toBe(true)
      expect(exists("public/blog/404.html")).toBe(false)
      expect(exists("public/page-data/blog/404.html")).toBe(false)
      expect(shown(read("de/404.html"))).toBe("de")
      expect(shown(read("de-at/404.html"))).toBe("de")
      expect(shown(read("fr/404.html"))).toBe("fr")
      expect(shown(read("404.html"))).toBe("en")
      expect(read("de-at/404.html")).toContain('window.pagePath="/de-at/404.html"')
    })

    it("drops the catch-all matchPath from the copy, not from the page", () => {
      const copy = readJson("public/page-data/fr/404.html/page-data.json")
      expect(copy.path).toBe("/fr/404.html")
      expect(copy).not.toHaveProperty("matchPath")
      expect(readJson("public/page-data/fr/404/page-data.json").matchPath).toBe("/fr/*")
    })

    it("writes the sections' 404 pages to .cache/not-found-pages.json (longest prefix first)", () => {
      expect(readJson(".cache/not-found-pages.json")).toEqual({
        version: 1,
        pages: [
          { prefix: "/de-at", path: "/de-at/404.html", source: "/de/404", file: "de-at/404.html" },
          { prefix: "/de", path: "/de/404.html", source: "/de/404", file: "de/404.html" },
          { prefix: "/fr", path: "/fr/404.html", source: "/fr/404", file: "fr/404.html" },
        ],
      })
    })

    it("keeps client-only routes, not the matchPath of a section's 404 page", () => {
      const matchPaths: Array<{ path: string; matchPath: string }> =
        readJson(".cache/match-paths.json")
      expect(matchPaths.map((m) => m.matchPath)).toContain("/de/app/*")
      expect(matchPaths.map((m) => m.matchPath)).not.toContain("/fr/*")
      expect(matchPaths.filter((m) => m.path.startsWith("/fr/"))).toEqual([])
    })
  })

  describe("little-gatsby serve --prefix-paths", () => {
    let server: ChildProcess | undefined
    const base = `http://127.0.0.1:${SERVE_PORT}`

    beforeAll(async () => {
      server = spawn(
        process.execPath,
        [bin, "serve", "--prefix-paths", "-p", String(SERVE_PORT), "-H", "127.0.0.1"],
        { cwd: dir, stdio: "pipe" },
      )
      await waitForOutput(server, "You can now view", "serve")
    })
    afterAll(() => stopProcess(server))

    it("answers unknown URLs with the 404 page of their section, else the site's", async () => {
      expect(
        await answers(base, [
          "/prefix/de/missing",
          "/prefix/de",
          "/prefix/de-at/x",
          "/prefix/de/100%25",
          // a soft 200 (the catch-all matchPath) before notFoundPages
          "/prefix/fr/x",
          "/prefix/fr",
          "/prefix/fr/x?a=1#h",
          // whole path segments only, case-sensitive
          "/prefix/deutsch/x",
          "/prefix/DE/x",
          "/prefix/blog/x",
          "/other",
        ]),
      ).toEqual({
        "/prefix/de/missing": "404 de",
        "/prefix/de": "404 de",
        "/prefix/de-at/x": "404 de",
        "/prefix/de/100%25": "404 de",
        "/prefix/fr/x": "404 fr",
        "/prefix/fr": "404 fr",
        "/prefix/fr/x?a=1#h": "404 fr",
        "/prefix/deutsch/x": "404 en",
        "/prefix/DE/x": "404 en",
        "/prefix/blog/x": "404 en",
        // outside the pathPrefix
        "/other": "404 plain",
      })
    })

    it("serves pages and client-only routes, also inside sections and when named 404", async () => {
      expect(
        await answers(base, [
          "/prefix",
          "/prefix/de/app/x",
          "/prefix/blog/404",
          "/prefix/de/404",
          "/prefix/de/404.html",
          "/prefix/fr/404.html",
        ]),
      ).toEqual({
        "/prefix": "200 home",
        "/prefix/de/app/x": "200 app",
        "/prefix/blog/404": "200 post",
        "/prefix/de/404": "200 de",
        "/prefix/de/404.html": "200 de",
        "/prefix/fr/404.html": "200 fr",
      })
    })

    it.skipIf(!chromium)(
      "shows the section's 404 page in the browser, also on client-side navigation",
      async () => {
        const browser = await chromium.launch()
        try {
          const { page, errors } = await newPage(browser, { warnings: true })
          const requests: string[] = []
          page.on("request", (r: any) => requests.push(new URL(r.url()).pathname))
          const response = await page.goto(`${base}/prefix/de/missing`)
          expect(response.status()).toBe(404)
          await page.waitForFunction(() => (window as any).__initialClientRender === true)
          // the URL is kept; the path prop is the URL's path without pathPrefix
          await expect.poll(() => page.textContent("#nf-prop-path")).toBe("/de/missing")
          expect(await page.textContent("#nf-path")).toBe("/prefix/de/missing")
          expect(await page.evaluate(() => location.pathname)).toBe("/prefix/de/missing")
          expect(await page.title()).toBe("Nicht gefunden")
          expect(await page.evaluate(() => document.documentElement.lang)).toBe("de")
          expect(
            await page.evaluate(() => (window as any).___loader.isPageNotFound(location.pathname)),
          ).toBe(true)

          await page.evaluate(() => ((window as any).__noReload = true))
          await page.evaluate(() => (window as any).___navigate("/prefix/fr/x"))
          await expect.poll(() => page.textContent("h1")).toBe("Page introuvable")
          expect(await page.evaluate(() => location.pathname)).toBe("/prefix/fr/x")
          await expect.poll(() => page.title()).toBe("Introuvable")
          expect(requests).toContain("/prefix/page-data/fr/404.html/page-data.json")

          // the client-only route of the section, then a section sharing the German 404 page
          await page.evaluate(() => (window as any).___navigate("/prefix/de/app/y"))
          await expect.poll(() => page.textContent("#splat")).toBe("y")
          await page.evaluate(() => (window as any).___navigate("/prefix/de-at/x"))
          await expect.poll(() => page.textContent("#nf-prop-path")).toBe("/de-at/x")
          expect(await page.textContent("h1")).toBe("Seite nicht gefunden")
          // outside the sections: the site's 404 page
          await page.evaluate(() => (window as any).___navigate("/prefix/blog/x"))
          await expect.poll(() => page.textContent("h1")).toBe("Not found")
          expect(await page.evaluate(() => location.pathname)).toBe("/prefix/blog/x")
          expect(await page.evaluate(() => (window as any).__noReload)).toBe(true)
          expect(without404(errors)).toEqual([])
          await page.close()
        } finally {
          await browser.close()
        }
      },
    )

    it.skipIf(!chromium)(
      "switches to the section's 404 page when a host serves only 404.html",
      async () => {
        const browser = await chromium.launch()
        try {
          const { page, errors } = await newPage(browser, { warnings: true })
          await page.route("**/prefix/fr/only-root", (route: any) =>
            route.fulfill({ status: 404, contentType: "text/html", body: read("404.html") }),
          )
          await page.goto(`${base}/prefix/fr/only-root`)
          await page.waitForFunction(() => (window as any).__initialClientRender === true)
          await expect.poll(() => page.textContent("h1")).toBe("Page introuvable")
          await expect.poll(() => page.title()).toBe("Introuvable")
          expect(await page.evaluate(() => location.pathname)).toBe("/prefix/fr/only-root")
          expect(without404(errors)).toEqual([])
          await page.close()
        } finally {
          await browser.close()
        }
      },
    )
  })

  describe("little-gatsby develop", () => {
    let child: ChildProcess | undefined
    let output = ""
    const base = `http://localhost:${DEVELOP_PORT}`

    beforeAll(async () => {
      child = spawn(process.execPath, [bin, "develop", "-p", String(DEVELOP_PORT)], {
        cwd: dir,
        stdio: "pipe",
      })
      child.stdout!.on("data", (d) => (output += String(d)))
      child.stderr!.on("data", (d) => (output += String(d)))
      await waitForOutput(child, "/___graphql", "dev server")
    })
    // develop persists its state when it stops: wait for that before the site is removed
    afterAll(() => stopProcess(child))

    it("answers unknown URLs with the 404 page of their section (no pathPrefix)", async () => {
      expect(
        await answers(
          base,
          [
            "/fr/x",
            "/fr",
            "/de/x",
            "/de/x/",
            "/de/100%25",
            "/de-at/x",
            "/de/app/x",
            "/blog/404",
            "/blog/x",
            "/deutsch/x",
          ],
          { headers: { accept: "text/html" } },
        ),
      ).toEqual({
        "/fr/x": "404 fr",
        "/fr": "404 fr",
        "/de/x": "404 de",
        "/de/x/": "404 de",
        "/de/100%25": "404 de",
        "/de-at/x": "404 de",
        "/de/app/x": "200 app",
        "/blog/404": "200 post",
        "/blog/x": "404 en",
        "/deutsch/x": "404 en",
      })
    })

    it("says nothing about the catch-all matchPath of the French 404 page (its own section's)", () => {
      expect(output).not.toContain('matchPath "/fr/*"')
      expect(output).not.toContain("notFoundPages:")
    })

    it("server-renders the section's 404 page with the requested path", async () => {
      const res = await fetch(`${base}/de/x`, { headers: { accept: "text/html" } })
      expect(res.status).toBe(404)
      expect(await res.text()).toContain('<p id="nf-prop-path">/de/x</p>')
    })

    it("serves no page-data for unknown URLs of the section with the catch-all 404 page", async () => {
      const pageData = async (p: string) => {
        const res = await fetch(`${base}/page-data/${p}/page-data.json`)
        return res.ok ? (await res.json()).path : res.status
      }
      expect({
        "fr/x": await pageData("fr/x"),
        "fr/404.html": await pageData("fr/404.html"),
        "de/app/x": await pageData("de/app/x"),
      }).toEqual({ "fr/x": 404, "fr/404.html": "/fr/404.html", "de/app/x": "/de/app/[...]" })
    })
  })
})
