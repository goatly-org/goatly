import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { chromium, newPage, pipeStdio, removeSite, stopProcess, waitForOutput } from "./e2e-helpers"
import { execFile } from "./exec"

/**
 * goatly inside another server (`develop({ embedded })`, the `host` API of goatly/node): a host
 * with its own URLs passes the requests it does not answer to goatly, which serves its pages, their
 * data and – under a base of its own – the modules and the HMR socket of its Vite dev server.
 */

const pkgDir = path.resolve(import.meta.dirname, "..")
const PORT = 9367

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "embedded-site", private: true, type: "module" }),
  "gatsby-config.mjs": `export default { siteMetadata: { title: "Embedded" }, trailingSlash: "always" }\n`,
  // a node from a file, sourced again by POST /__refresh
  "gatsby-node.mjs": `import fs from "node:fs"
export const sourceNodes = ({ actions, createNodeId, createContentDigest }) => {
  const { text } = JSON.parse(fs.readFileSync("note.json", "utf8"))
  actions.createNode({
    id: createNodeId("note"),
    text,
    internal: { type: "Note", contentDigest: createContentDigest(text) },
  })
}
`,
  "note.json": JSON.stringify({ text: "first" }),
  "src/components/title.tsx": `import { graphql, useStaticQuery } from "gatsby"
export default function Title() {
  const data = useStaticQuery(graphql\`{ site { siteMetadata { title } } }\`)
  return <strong id="title">{data.site.siteMetadata.title}</strong>
}
`,
  "src/pages/index.tsx": `import { Link } from "gatsby"
import Title from "../components/title"
export default function Index() {
  return (
    <main>
      <Title />
      <h1>index</h1>
      <Link to="/about/" id="to-about">about</Link>
      <Link to="/host-page/" id="to-host">the host's page</Link>
      <Link to="/shared/" id="to-shared">a page both have</Link>
    </main>
  )
}
`,
  "src/pages/about.tsx": "export default function About() { return <h1>about</h1> }\n",
  "src/pages/shared.tsx": "export default function Shared() { return <h1>goatly's shared</h1> }\n",
  "src/pages/404.tsx": "export default function NotFound() { return <h1>goatly's 404</h1> }\n",
  "src/pages/click.tsx": `export default function Click() {
  return (
    <button
      onClick={() => {
        throw new Error("thrown on click")
      }}
    >
      click
    </button>
  )
}
`,
  "src/pages/app/[...].tsx": "export default function App() { return <h1>app</h1> }\n",
  // the host: answers /host-page/ and /shared/ (which goatly has too) itself, passes everything
  // else to goatly, and decides whose 404 page an unknown URL gets
  "host.mjs": `import fs from "node:fs"
import http from "node:http"
import path from "node:path"
const { develop, host } = await import(${JSON.stringify(pathToFileURL(path.join(pkgDir, "dist/node/index.js")).href)})
let dev
const html = (res, status, body) => {
  res.statusCode = status
  res.setHeader("Content-Type", "text/html; charset=utf-8")
  res.end("<!doctype html><html><body>" + body + "</body></html>")
}
const own = { "/host-page/": "the host's page", "/shared/": "the host's shared" }
const transformOptions = { modulePrefix: "virtual:host/sq/", dev: true, client: true }
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost")
  if (own[url.pathname]) return html(res, 200, "<h1>" + own[url.pathname] + "</h1>")
  if (url.pathname === "/__test") {
    const markers = fs.mkdtempSync(path.join(process.cwd(), ".markers-"))
    res.setHeader("Content-Type", "application/json")
    return res.end(
      JSON.stringify({
        query: await host.runQuery("query ($limit: Int) { allNote(limit: $limit) { nodes { text } } }", { limit: 1 }),
        badQuery: await host.runQuery("{ nope }"),
        site: host.getSite(),
        pages: host.getPages(),
        staticQueryOfUnknownHash: await host.runStaticQuery("0"),
        staticQueryByText: await host.runStaticQuery("0", "{ site { siteMetadata { title } } }"),
        source: await host.transformSource(
          'import { graphql, useStaticQuery } from "gatsby"\\nexport default function T() { return <b>{useStaticQuery(graphql\\\`{ site { buildTime } }\\\`).site.buildTime}</b> }',
          path.join(process.cwd(), "src/components/t.js"),
          transformOptions,
        ),
        dependency: await host.transformSource(
          "export const a = <b />",
          path.join(process.cwd(), "node_modules/some-dependency/index.js"),
          transformOptions,
        ),
        defines: host.defines({
          pathPrefix: "/p", basePath: "/p", assetPrefix: "", trailingSlash: "always",
          prefetch: false, hosted: true, stage: "develop",
        }),
        markers: [
          host.writeHostPageMarkers(markers, ["/", "/a/b/"]),
          host.writeHostPageMarkers(markers, ["/", "/c"]),
          fs.readFileSync(path.join(markers, "page-data/a/b/page-data.json"), "utf8"),
          fs.existsSync(path.join(markers, "page-data/index/page-data.json")),
          fs.existsSync(path.join(markers, "page-data/c/page-data.json")),
        ],
      }),
    )
  }
  dev.handle(req, res, () => {
    // nothing of goatly's. An unknown URL a browser navigates to gets the site's 404 page
    if (!String(req.headers.accept).includes("text/html")) return html(res, 404, "<h1>the host's 404</h1>")
    dev.renderNotFound(req, res, () => html(res, 404, "<h1>the host's 404</h1>"))
  })
})
dev = await develop({
  directory: process.cwd(),
  embedded: { server, isHostPage: (pathname) => pathname === "/shared" || pathname === "/shared/" },
})
let updates = 0
dev.onDataUpdate(() => console.log("data update " + ++updates))
server.listen(${PORT}, () => console.log("host ready"))
const stop = async () => {
  await dev.close()
  server.closeAllConnections()
  server.close(() => process.exit(0))
}
process.on("SIGTERM", stop)
process.on("SIGINT", stop)
process.on("message", (m) => m?.type === "goatly:signal" && stop())
`,
}

function createSite(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-embedded-"))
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

describe("e2e: develop embedded in a host server", () => {
  const base = `http://localhost:${PORT}`
  let dir: string
  let child: ChildProcess | undefined
  let output = ""
  let browser: any
  const get = (pathname: string, accept = "text/html") =>
    fetch(base + pathname, { headers: { accept } })

  beforeAll(async () => {
    dir = createSite()
    child = spawn(process.execPath, ["host.mjs"], {
      cwd: dir,
      stdio: pipeStdio,
      env: { ...process.env, ENABLE_GOATLY_REFRESH_ENDPOINT: "true" },
    })
    child.stdout!.on("data", (d) => (output += String(d)))
    await waitForOutput(child, "host ready", "the host")
    browser = await chromium?.launch()
  })
  afterAll(async () => {
    await browser?.close()
    await stopProcess(child)
    removeSite(dir)
  })

  it("does not listen itself, and says where it is embedded", () => {
    expect(output).toContain("embedded under /__goatly/")
    expect(output).not.toContain("You can now view your site")
  })

  it("serves pages whose modules are under the base", async () => {
    const response = await get("/")
    expect(response.status).toBe(200)
    const html = await response.text()
    expect(html).toContain("<h1>index</h1>")
    expect(html).toContain('<strong id="title">Embedded</strong>')
    const scripts = [...html.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)].map((m) => m[1]!)
    expect(scripts.length).toBeGreaterThan(0)
    for (const src of scripts) expect(src.startsWith("/__goatly/"), src).toBe(true)
    for (const src of scripts) expect((await get(src, "*/*")).status, src).toBe(200)
  })

  it("leaves URLs outside the base to the host", async () => {
    // (Vite in middleware mode would answer them: they are the host's own Vite's URLs)
    for (const url of ["/@vite/client", "/src/pages/index.tsx"]) {
      const response = await get(url, "*/*")
      expect(response.status, url).toBe(404)
      expect(await response.text(), url).toContain("the host's 404")
    }
    const module = await get("/__goatly/src/pages/index.tsx", "*/*")
    expect(module.status).toBe(200)
    expect(module.headers.get("content-type")).toContain("javascript")
  })

  it("passes on URLs without a page: whose 404 page they get is the host's to decide", async () => {
    // (the site has a 404 page: handle() does not answer with it by itself)
    const fetched = await get("/nope/", "*/*")
    expect(fetched.status).toBe(404)
    expect(await fetched.text()).toContain("the host's 404")
    // the host asked for it: renderNotFound()
    const navigated = await get("/nope/")
    expect(navigated.status).toBe(404)
    expect(await navigated.text()).toContain("<h1>goatly&#x27;s 404</h1>")
  })

  it("answers page-data: its pages, and the marker for what is the host's", async () => {
    const pageData = async (page: string) =>
      (await get(`/page-data/${page}/page-data.json`, "*/*")).json()
    expect((await pageData("about")).path).toBe("/about/")
    // a page the host claims although goatly has it too (isHostPage), and URLs goatly has no page
    // for (a page of the host's, or none at all): the browser runtime loads the document
    for (const page of ["shared", "host-page", "nope"])
      expect(await pageData(page), page).toEqual({ hostPage: true })
  })

  it("gives the host its data layer, its pages and their files", async () => {
    const state = await (await get("/__test", "*/*")).json()
    expect(state.query).toEqual({ data: { allNote: { nodes: [{ text: "first" }] } } })
    expect(state.badQuery.data).toBeUndefined()
    expect(state.badQuery.errors[0].message).toContain('Cannot query field "nope"')
    expect(state.site).toEqual({
      publicDir: path.join(fs.realpathSync(dir), "public"),
      pathPrefix: "",
      prefixPaths: false,
    })
    expect(state.pages).toEqual(
      expect.arrayContaining([
        { path: "/", htmlFile: "index.html", pageDataFile: "page-data/index/page-data.json" },
        {
          path: "/about/",
          htmlFile: "about/index.html",
          pageDataFile: "page-data/about/page-data.json",
        },
        {
          path: "/404.html",
          htmlFile: "404.html",
          pageDataFile: "page-data/404.html/page-data.json",
        },
      ]),
    )
    expect(state.staticQueryOfUnknownHash.errors[0].message).toContain("did not extract it")
    expect(state.staticQueryByText).toEqual({
      data: { site: { siteMetadata: { title: "Embedded" } } },
    })
  })

  it("compiles a source file of the site for the host's own bundles", async () => {
    const state = await (await get("/__test", "*/*")).json()
    // a static query: an import of the module the host provides, under the host's prefix
    expect(state.source.staticQueries).toEqual([
      { hash: expect.stringMatching(/^\d+$/), text: "{ site { buildTime } }" },
    ])
    expect(state.source.code).toContain(
      `from "virtual:host/sq/${state.source.staticQueries[0].hash}"`,
    )
    // JSX in a .js file, with the development runtime and Fast Refresh of the dev server
    expect(state.source.code).toContain("react/jsx-dev-runtime")
    expect(state.source.code).toContain("$RefreshReg$")
    expect(state.source.code).not.toContain("<b>")
    // a dependency is not the site's source
    expect(state.dependency).toBeNull()
    expect(state.defines).toMatchObject({
      __PATH_PREFIX__: '"/p"',
      __BASE_PATH__: '"/p"',
      __TRAILING_SLASH__: '"always"',
      __PREFETCH__: "false",
      __HOSTED__: "true",
    })
  })

  it("marks the host's pages in an output directory, and leaves the page-data that is there", async () => {
    const { markers } = await (await get("/__test", "*/*")).json()
    // (two markers written, then one: `/` has its file already)
    expect(markers).toEqual([2, 1, '{"hostPage":true}', true, true])
  })

  it.skipIf(!chromium)(
    "navigates to its own pages on the client, and loads the documents of the host's",
    async () => {
      const { page, errors } = await newPage(browser)
      const failed: string[] = []
      page.on("response", (r: any) => {
        if (r.status() >= 400) failed.push(`${r.status()} ${r.url()}`)
      })
      await page.goto(`${base}/`, { waitUntil: "networkidle" })
      await page.waitForFunction(() => typeof (window as any).___loader === "object")
      await page.evaluate(() => ((window as any).__sameDocument = true))
      await page.click("#to-about")
      await page.waitForFunction(() => document.querySelector("h1")?.textContent === "about")
      expect(await page.evaluate(() => (window as any).__sameDocument)).toBe(true)
      await page.goBack()
      await page.waitForFunction(() => document.querySelector("h1")?.textContent === "index")
      // the host's page: the marker for its page-data makes `<Link>` load the document
      await page.click("#to-host")
      await page.waitForFunction(
        () => document.querySelector("h1")?.textContent === "the host's page",
      )
      expect(await page.evaluate(() => (window as any).__sameDocument)).toBeUndefined()
      // a page both have is the host's: not goatly's, rendered in place
      await page.goBack()
      await page.waitForFunction(() => typeof (window as any).___loader === "object")
      await page.click("#to-shared")
      await page.waitForFunction(
        () => document.querySelector("h1")?.textContent === "the host's shared",
      )
      expect(failed).toEqual([])
      expect(errors).toEqual([])
      await page.close()
    },
  )

  it.skipIf(!chromium)(
    "hot-updates over the host's server (the HMR socket under the base)",
    async () => {
      const { page, errors } = await newPage(browser)
      await page.goto(`${base}/about/`, { waitUntil: "networkidle" })
      await page.waitForFunction(() => typeof (window as any).___loader === "object")
      await page.evaluate(() => ((window as any).__sameDocument = true))
      fs.writeFileSync(
        path.join(dir, "src/pages/about.tsx"),
        "export default function About() { return <h1>about, edited</h1> }\n",
      )
      await page.waitForFunction(
        () => document.querySelector("h1")?.textContent === "about, edited",
      )
      expect(await page.evaluate(() => (window as any).__sameDocument)).toBe(true)
      expect(errors).toEqual([])
      await page.close()
    },
  )

  it.skipIf(!chromium)(
    "shows an error of the browser at its place in the source (modules under the base)",
    async () => {
      const page = await browser.newPage()
      await page.goto(`${base}/click/`, { waitUntil: "networkidle" })
      await page.waitForFunction(() => typeof (window as any).___loader === "object")
      await page.click("button")
      await page.waitForSelector("vite-error-overlay", { state: "attached" })
      const overlay = await page.evaluate(() => {
        const shadow = document.querySelector("vite-error-overlay")!.shadowRoot!
        const text = (selector: string) => shadow.querySelector(selector)?.textContent?.trim() ?? ""
        return {
          message: text(".message-body"),
          file: text(".file"),
          frame: text(".frame"),
          stack: text(".stack"),
        }
      })
      // mapped from the module the browser ran (/__goatly/src/pages/click.tsx) to the source file
      expect(overlay.message).toMatch(
        /^Unhandled runtime error in onClick \(.*click\.tsx:5\)\n\nError: thrown on click$/,
      )
      expect(overlay.file).toMatch(/click\.tsx:5:15$/)
      expect(overlay.frame).toMatch(/^5 +\| +throw new Error\("thrown on click"\)/m)
      expect(overlay.stack).toMatch(/at onClick \(.*click\.tsx:5:15\)/)
      await page.close()
    },
  )

  it("tells the host when data changed", async () => {
    fs.writeFileSync(path.join(dir, "note.json"), JSON.stringify({ text: "second" }))
    const refresh = await fetch(`${base}/__refresh`, { method: "POST" })
    expect(refresh.status).toBe(200)
    await expect.poll(() => output, { timeout: 20_000 }).toContain("data update 1")
    const state = await (await get("/__test", "*/*")).json()
    expect(state.query).toEqual({ data: { allNote: { nodes: [{ text: "second" }] } } })
  })
})

describe("e2e: a hosted build", () => {
  let dir: string
  /** builds the site and returns the text of its browser bundles */
  const bundles = (hosted: boolean) => {
    // (a script file, not `node -e`: the build's child processes inherit the flags of this one)
    execFile(process.execPath, ["build.mjs", hosted ? "hosted" : "plain"], { cwd: dir })
    const assets = path.join(dir, "public/assets")
    return fs
      .readdirSync(assets)
      .filter((file) => file.endsWith(".js"))
      .map((file) => fs.readFileSync(path.join(assets, file), "utf8"))
      .join("\n")
  }

  beforeAll(() => {
    dir = createSite()
    fs.writeFileSync(
      path.join(dir, "build.mjs"),
      `const { build } = await import(${JSON.stringify(pathToFileURL(path.join(pkgDir, "dist/node/index.js")).href)})
await build({ directory: process.cwd(), hosted: process.argv[2] === "hosted" })
process.exit(0)
`,
    )
  })
  afterAll(() => removeSite(dir))

  it("builds the browser runtime for a host, also in the bundler's process", () => {
    // (the bundles are built in a child process, which loads the site itself: what the page loader
    // does for a host's pages – reading the marker in place of page-data – is compiled in only
    // when that process knows the build is hosted)
    expect(bundles(true)).toContain("hostPage")
    expect(bundles(false)).not.toContain("hostPage")
  })
})
