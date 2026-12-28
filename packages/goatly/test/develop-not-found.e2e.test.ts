import fs from "node:fs"
import path from "node:path"
import type { ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  chromium,
  createSite,
  freePort,
  newPage,
  removeSite,
  startDevelop,
  stopProcess,
} from "./e2e-helpers"

/**
 * develop's own 404 page (a URL without a page, in a site without a 404 page) runs the site in the
 * browser, as Gatsby's development 404 page does: `onClientEntry` runs, and a browser redirect of
 * the URL (createRedirect with `redirectInBrowser`) is followed. Sites redirect old URLs that way,
 * and a build serves those from the host's 404.html or a redirect page.
 */

const PORT = await freePort()

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "dev-not-found-site", private: true, type: "module" }),
  "gatsby-config.js": `export default { trailingSlash: "always" }\n`,
  "gatsby-node.js": `import fs from "node:fs"
import path from "node:path"
export const createPages = ({ actions }) => {
  const redirectInBrowser = true
  actions.createRedirect({ fromPath: "/old", toPath: "/new/", isPermanent: true, redirectInBrowser })
  actions.createRedirect({ fromPath: "/Docs/Old.html", toPath: "/new/", redirectInBrowser, ignoreCase: true })
  // (one for the host: the browser doesn't follow it)
  actions.createRedirect({ fromPath: "/host-only", toPath: "/new/" })
  // pages from data: one per file, with the same template
  for (const name of fs.readdirSync("data"))
    actions.createPage({
      path: \`/data/\${name}/\`,
      component: path.resolve("src/templates/data.tsx"),
      context: { name },
    })
  // pages whose paths look like files, and a client-only route
  for (const [path_, matchPath] of [["/docs/intro.html"], ["/docs/v1.2/"], ["/app/", "/app/*"]])
    actions.createPage({
      path: path_,
      matchPath,
      component: path.resolve("src/templates/data.tsx"),
      context: { name: path_ },
    })
}
`,
  "gatsby-browser.js": `export const onClientEntry = () => {
  window.__clientEntries = (window.__clientEntries || 0) + 1
}
`,
  "data/one": "",
  "src/templates/data.tsx": `export default function Data({ pageContext }: any) {
  return <h1>data {pageContext.name}</h1>
}
`,
  "src/pages/index.tsx": "export default function Index() { return <h1>index</h1> }\n",
  "src/pages/new.tsx": "export default function New() { return <h1>new</h1> }\n",
}

describe("e2e: develop's 404 page of a site without a 404 page", () => {
  let dir: string
  let child: ChildProcess | undefined
  let browser: any
  const url = (pathname: string) => `http://localhost:${PORT}${pathname}`
  /** a page with its errors, without the one for the 404 status of the document itself */
  const open = async () => {
    const { page, errors } = await newPage(browser, { warnings: true })
    return { page, errors: () => errors.filter((e) => !e.includes("status of 404")) }
  }

  beforeAll(async () => {
    dir = createSite("dev-not-found", { files })
    child = await startDevelop(dir, {
      port: PORT,
      env: { ...process.env, ENABLE_GOATLY_REFRESH_ENDPOINT: "true" },
    })
    if (chromium) browser = await chromium.launch()
  })
  afterAll(async () => {
    await browser?.close()
    await stopProcess(child)
    removeSite(dir)
  })

  it("serves the 404 page with the site's client entry", async () => {
    // (also for a URL that cannot be decoded, which Vite's HTML transform doesn't take)
    for (const pathname of ["/nowhere/", "/old", "/host-only", "/100%", "/a%zz/"]) {
      const res = await fetch(url(pathname), { headers: { accept: "text/html" } })
      const html = await res.text()
      expect([pathname, res.status]).toEqual([pathname, 404])
      expect(html).toContain("<h1>404: page not found</h1>")
      expect(html).toContain("window.___devNotFound=true")
      expect(html).toMatch(/<script type="module" src="[^"]*\/runtime\/client-entry\.js">/)
      // (Vite's client, as on the pages)
      expect(html).toContain('src="/@vite/client"')
    }
  })

  it("serves pages whose path has an extension to clients that don't ask for HTML", async () => {
    // (curl, fetch and link checkers send "*/*")
    const get = (pathname: string, accept: string) => fetch(url(pathname), { headers: { accept } })
    for (const accept of ["*/*", "text/html"])
      for (const pathname of ["/docs/intro.html", "/docs/v1.2"]) {
        const res = await get(pathname, accept)
        expect([pathname, accept, res.status]).toEqual([pathname, accept, 200])
        expect(res.headers.get("content-type")).toContain("text/html")
        expect(await res.text()).toContain(pathname)
      }
    // a missing file gets no HTML, also below a client-only route
    for (const pathname of ["/nowhere.png", "/nowhere.html", "/app/nowhere.png"]) {
      const res = await get(pathname, "*/*")
      expect([pathname, res.status]).toEqual([pathname, 404])
      expect(await res.text()).not.toContain("<html")
    }
  })

  it.skipIf(!chromium)("follows the browser redirect of a URL without a page", async () => {
    for (const from of ["/old", "/old/", "/docs/old.html"]) {
      const { page, errors } = await open()
      await page.goto(url(from))
      await page.waitForURL(url("/new/"))
      await page.waitForSelector("h1:text-is('new')")
      expect([from, errors()]).toEqual([from, []])
      await page.close()
    }
  })

  it.skipIf(!chromium)("runs onClientEntry and keeps the 404 page of other URLs", async () => {
    for (const pathname of ["/nowhere/", "/host-only"]) {
      const { page, errors } = await open()
      await page.goto(url(pathname))
      await page.waitForFunction(() => (window as any).__clientEntries === 1)
      expect(page.url()).toBe(url(pathname))
      expect(await page.textContent("h1")).toBe("404: page not found")
      expect([pathname, errors()]).toEqual([pathname, []])
      await page.close()
    }
  })

  it.skipIf(!chromium)("loads the document when the site navigates", async () => {
    // (the 404 page renders no router: e.g. gatsby-plugin-catch-links, which calls navigate() for
    // a click on a link of the page list)
    for (const replace of [false, true]) {
      const { page, errors } = await open()
      /** the paths of the documents the page loaded */
      const documents: string[] = []
      page.on("request", (request: any) => {
        if (request.isNavigationRequest()) documents.push(new URL(request.url()).pathname)
      })
      await page.goto(url("/"))
      await page.goto(url("/nowhere/"))
      await page.waitForFunction(() => (window as any).__clientEntries === 1)
      const entries = await page.evaluate(() => history.length)
      await page.evaluate(
        (replace: boolean) => (window as any).___navigate("/new/", { replace }),
        replace,
      )
      await page.waitForURL(url("/new/"))
      await page.waitForSelector("h1:text-is('new')")
      // `replace` takes the place of the 404 page in the history
      expect([replace, await page.evaluate(() => history.length)]).toEqual([
        replace,
        replace ? entries : entries + 1,
      ])
      // a redirect is followed first, as on the site's pages: its target is the document loaded
      await page.goto(url("/nowhere/"))
      await page.waitForFunction(() => (window as any).__clientEntries === 1)
      documents.length = 0
      await page.evaluate(() => (window as any).___navigate("/old"))
      await page.waitForURL(url("/new/"))
      await page.waitForSelector("h1:text-is('new')")
      expect([replace, documents]).toEqual([replace, ["/new/"]])
      expect([replace, errors()]).toEqual([replace, []])
      await page.close()
    }
  })

  it.skipIf(!chromium)("shows the page of the URL once data creates it", async () => {
    // (with a template that pages use already: the site's page components stay the same, so Vite
    // has nothing to reload. The open page asks the dev server after the data update)
    const { page, errors } = await open()
    await page.goto(url("/data/two/"))
    await page.waitForFunction(() => (window as any).__clientEntries === 1)
    expect(await page.textContent("h1")).toBe("404: page not found")
    fs.writeFileSync(path.join(dir, "data/two"), "")
    expect((await fetch(url("/__refresh"), { method: "POST" })).status).toBe(200)
    await page.waitForSelector("h1:text-is('data two')", { timeout: 20_000 })
    expect(page.url()).toBe(url("/data/two/"))
    // another data update leaves a 404 page whose URL still has no page as it is
    const other = await open()
    // (the questions the page asks the dev server on Vite's websocket, and the answers "found")
    let questions = 0
    let found = 0
    other.page.on("websocket", (socket: any) => {
      socket.on("framesent", (frame: any) => {
        if (String(frame.payload).includes("goatly:dev-not-found")) questions++
      })
      socket.on("framereceived", (frame: any) => {
        if (String(frame.payload).includes("goatly:dev-found")) found++
      })
    })
    await other.page.goto(url("/data/three/"))
    await other.page.waitForFunction(() => (window as any).__clientEntries === 1)
    await other.page.evaluate(() => ((window as any).__same = true))
    const asked = questions
    fs.writeFileSync(path.join(dir, "data/four"), "")
    expect((await fetch(url("/__refresh"), { method: "POST" })).status).toBe(200)
    await expect
      .poll(
        async () => (await fetch(url("/data/four/"), { headers: { accept: "text/html" } })).status,
      )
      .toBe(200)
    await expect
      .poll(() => questions, { message: "the page asked after the update" })
      .toBeGreaterThan(asked)
    // A round trip on the page's websocket: the server handled the question, and an answer
    // "found" would have come first. (A string: Vitest would transform a function's `import()`.)
    await other.page.evaluate(`import("/@vite/client").then(({ createHotContext }) => {
      const hot = createHotContext("/__test-probe")
      return new Promise((resolve, reject) => {
        setTimeout(() => reject(new Error("no answer to goatly:data-version")), 15000)
        hot.on("goatly:data-update", resolve)
        hot.send("goatly:data-version")
      })
    })`)
    expect(found).toBe(0)
    expect(await other.page.evaluate(() => (window as any).__same)).toBe(true)
    expect(await other.page.textContent("h1")).toBe("404: page not found")
    expect([errors(), other.errors()]).toEqual([[], []])
    await page.close()
    await other.page.close()
  })

  it.skipIf(!chromium)("shows a page that data created while the 404 page loaded", async () => {
    // (the update is announced before the client entry has run: the 404 page asks when it starts)
    const { page, errors } = await open()
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    await page.route(/\/runtime\/client-entry\.js/, async (route: any) => {
      await held
      await route.continue()
    })
    let connected!: () => void
    const clientConnected = new Promise<void>((resolve) => (connected = resolve))
    const announced = new Promise<void>((resolve) => {
      page.on("websocket", (socket: any) =>
        socket.on("framereceived", (frame: any) => {
          const payload = String(frame.payload)
          if (payload.includes(`"type":"connected"`)) connected()
          if (payload.includes("goatly:data-update")) resolve()
        }),
      )
    })
    const response = await page.goto(url("/data/five/"), { waitUntil: "commit" })
    expect(response.status()).toBe(404)
    // (an update sent before Vite's client connects never reaches the page)
    await clientConnected
    fs.writeFileSync(path.join(dir, "data/five"), "")
    expect((await fetch(url("/__refresh"), { method: "POST" })).status).toBe(200)
    await announced
    release()
    await page.waitForSelector("h1:text-is('data five')", { timeout: 20_000 })
    expect(page.url()).toBe(url("/data/five/"))
    expect(errors()).toEqual([])
    await page.close()
  })

  it.skipIf(!chromium)("shows the page of the URL once its file is added", async () => {
    // (Vite's client reloads the 404 page, as it reloads the site's pages)
    const { page, errors } = await open()
    await page.goto(url("/added/"))
    await page.waitForFunction(() => (window as any).__clientEntries === 1)
    expect(await page.textContent("h1")).toBe("404: page not found")
    fs.writeFileSync(
      path.join(dir, "src/pages/added.tsx"),
      "export default function Added() { return <h1>added</h1> }\n",
    )
    await page.waitForSelector("h1:text-is('added')", { timeout: 20_000 })
    expect(page.url()).toBe(url("/added/"))
    expect(errors()).toEqual([])
    await page.close()
  })
})
