import fs from "node:fs"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  bin,
  chromium,
  createSite,
  freePort,
  newPage,
  removeSite,
  stopProcess,
  waitForOutput,
} from "./e2e-helpers"

/**
 * A client-only route (`/docs/*`) over many static pages, with a pathPrefix: the list of the pages
 * is not part of the app's JavaScript, but in files that the browser loads when it needs them.
 */

const PORT = await freePort()
const PAGES = 3000

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "match-paths-site", private: true, type: "module" }),
  "gatsby-config.mjs": `export default { pathPrefix: "/prefix" }\n`,
  "gatsby-node.mjs": `import path from "node:path"
export const createPages = ({ actions }) => {
  const doc = path.resolve("src/templates/doc.jsx")
  const count = ${PAGES} + Number(process.env.MORE_PAGES ?? 0)
  for (let i = 0; i < count; i++)
    actions.createPage({ path: \`/docs/page-\${i}/\`, component: doc, context: { i } })
}
`,
  "gatsby-browser.js":
    "export const onInitialClientRender = () => {\n  window.__initialClientRender = true\n}\n",
  "src/templates/doc.jsx":
    "export default function Doc({ pageContext }) { return <h1>Page {pageContext.i}</h1> }\n",
  "src/pages/docs/[...].jsx":
    'export default function Any({ params }) { return <h1>Any: {params["*"]}</h1> }\n',
  "src/pages/index.jsx": "export default function Index() { return <h1>Home</h1> }\n",
  "src/pages/404.jsx": "export default function NotFound() { return <h1>Not found</h1> }\n",
}

describe("e2e: a client-only route over many static pages", () => {
  let dir: string
  const build = (env: Record<string, string> = {}) =>
    execFileSync(process.execPath, [bin, "build", "--prefix-paths"], {
      cwd: dir,
      encoding: "utf8",
      stdio: "pipe",
      env: { ...process.env, ...env },
    })
  const lists = () => fs.readdirSync(path.join(dir, "public/page-data/match-paths")).sort()
  const assets = () => fs.readdirSync(path.join(dir, "public/assets")).sort()

  beforeAll(() => {
    dir = createSite("match-paths", { files })
    build()
  })
  afterAll(() => {
    if (dir) removeSite(dir)
  })

  it("keeps the pages out of the app's JavaScript, and in .cache/match-paths.json", () => {
    for (const file of assets().filter((f) => f.endsWith(".js")))
      expect(fs.readFileSync(path.join(dir, "public/assets", file), "utf8")).not.toContain("page-1")
    expect(lists()).toContain("index.json")
    const matchPaths = JSON.parse(
      fs.readFileSync(path.join(dir, ".cache/match-paths.json"), "utf8"),
    )
    expect(matchPaths).toHaveLength(PAGES + 1)
    expect(matchPaths.at(-1)).toEqual({ path: "/docs/[...]/", matchPath: "/docs/*" })
  })

  describe.skipIf(!chromium)("in the browser", () => {
    let server: ChildProcess | undefined
    let browser: any
    const base = `http://127.0.0.1:${PORT}/prefix`
    beforeAll(async () => {
      server = spawn(
        process.execPath,
        [bin, "serve", "--prefix-paths", "-p", String(PORT), "-H", "127.0.0.1"],
        { cwd: dir, stdio: "pipe" },
      )
      await waitForOutput(server, "You can now view", "serve")
      browser = await chromium.launch()
    })
    afterAll(async () => {
      await browser?.close()
      await stopProcess(server)
    })

    async function open(pathname: string, prepare?: (page: any) => Promise<void>) {
      const { page, errors } = await newPage(browser, { warnings: true })
      const requests: string[] = []
      page.on("request", (r: any) => requests.push(new URL(r.url()).pathname))
      await prepare?.(page)
      await page.goto(`${base}${pathname}`)
      await page.waitForFunction(() => (window as any).__initialClientRender === true)
      await page.evaluate(() => ((window as any).__noReload = true))
      const navigate = async (to: string, heading: string) => {
        await page.evaluate((p: string) => (window as any).___navigate(p), `/prefix${to}`)
        await expect.poll(() => page.textContent("h1")).toBe(heading)
        expect(new URL(page.url()).pathname).toBe(`/prefix${to}`)
      }
      const reloaded = async () => !(await page.evaluate(() => (window as any).__noReload))
      const listRequests = () => requests.filter((r) => r.includes("/match-paths/"))
      return { page, errors, navigate, reloaded, listRequests }
    }

    it("navigates to static pages and to the route, without 404 requests", async () => {
      const { page, errors, navigate, reloaded, listRequests } = await open("/")
      expect(listRequests()).toEqual([])
      await navigate("/docs/page-7/", "Page 7")
      expect(listRequests()).toHaveLength(2)
      await navigate("/docs/page-7/more", "Any: page-7/more")
      await navigate("/docs/page-70/", "Page 70")
      expect(listRequests()).toHaveLength(2)
      await page.goBack()
      await expect.poll(() => page.textContent("h1")).toBe("Any: page-7/more")
      expect(await reloaded()).toBe(false)
      expect(errors).toEqual([])
      await page.close()
    })

    it("opens static pages and URLs of the route directly, without the list", async () => {
      for (const [url, heading] of [
        ["/docs/page-8/", "Page 8"],
        ["/docs/nope/x", "Any: nope/x"],
      ] as const) {
        const { page, errors, listRequests } = await open(url)
        await expect.poll(() => page.textContent("h1")).toBe(heading)
        expect(listRequests()).toEqual([])
        expect(errors).toEqual([])
        await page.close()
      }
    })

    it("works on a host that serves 404.html for the route's URLs, also without the list", async () => {
      const notFound = fs.readFileSync(path.join(dir, "public/404.html"), "utf8")
      const shell = notFound.replace(
        /window\.pagePath="[^"]*"/,
        'window.pagePath="/offline-plugin-app-shell-fallback/"',
      )
      expect(shell).not.toBe(notFound)
      for (const [body, withList] of [
        [notFound, true],
        [notFound, false],
        // (gatsby-plugin-offline's answer offline)
        [shell, false],
      ] as const) {
        const { page } = await open("/docs/nope/x", async (p) => {
          await p.route("**/docs/nope/x", (route: any) =>
            route.fulfill({ status: 404, contentType: "text/html", body }),
          )
          if (!withList) await p.route("**/match-paths/*.json", (route: any) => route.abort())
        })
        await expect.poll(() => page.textContent("h1")).toBe("Any: nope/x")
        await page.close()
      }
    })

    it("without the list: static pages load as usual, other URLs from the server", async () => {
      const { page, navigate, reloaded } = await open("/", (p) =>
        p.route("**/match-paths/*.json", (route: any) => route.abort()),
      )
      await navigate("/docs/page-9/", "Page 9")
      expect(await reloaded()).toBe(false)
      await navigate("/docs/nope/y", "Any: nope/y")
      expect(await reloaded()).toBe(true)
      await page.close()
    })
  })

  it("builds only the new page's HTML when a page is added", () => {
    const before = { assets: assets(), lists: lists() }
    const output = build({ MORE_PAGES: "1" })
    expect(output).toMatch(new RegExp(`\\b${PAGES + 4} unchanged`))
    expect(assets()).toEqual(before.assets)
    // (and one file of the list, with the index)
    expect(lists().filter((f) => !before.lists.includes(f))).toHaveLength(1)
  })
})
