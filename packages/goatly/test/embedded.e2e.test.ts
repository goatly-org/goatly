import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { chromium, newPage, pipeStdio, removeSite, stopProcess, waitForOutput } from "./e2e-helpers"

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
    </main>
  )
}
`,
  "src/pages/about.tsx": "export default function About() { return <h1>about</h1> }\n",
  "src/pages/app/[...].tsx": "export default function App() { return <h1>app</h1> }\n",
  // the host: answers /host-page/ itself, and what goatly has nothing for
  "host.mjs": `import http from "node:http"
const { develop, host } = await import(${JSON.stringify(pathToFileURL(path.join(pkgDir, "dist/node/index.js")).href)})
let dev
const html = (res, status, body) => {
  res.statusCode = status
  res.setHeader("Content-Type", "text/html; charset=utf-8")
  res.end("<!doctype html><html><body>" + body + "</body></html>")
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost")
  if (url.pathname === "/host-page/") return html(res, 200, "<h1>the host's page</h1>")
  if (url.pathname === "/page-data/host-page/page-data.json") {
    res.setHeader("Content-Type", "application/json")
    return res.end(host.HOST_PAGE_DATA)
  }
  if (url.pathname === "/__test") {
    const hash = Object.keys(JSON.parse(url.searchParams.get("queries") ?? "{}"))[0]
    res.setHeader("Content-Type", "application/json")
    return res.end(
      JSON.stringify({
        hasPage: Object.fromEntries(
          ["/", "/about", "/about/", "/app/a/b", "/nope/", "/host-page/"].map((p) => [p, dev.hasPage(p)]),
        ),
        query: await host.runQuery("query ($limit: Int) { allNote(limit: $limit) { nodes { text } } }", { limit: 1 }),
        badQuery: await host.runQuery("{ nope }"),
        site: host.getSite(),
        pages: host.getPages().map((page) => page.path).sort(),
        staticQueryOfUnknownHash: await host.runStaticQuery("0"),
        staticQueryByText: await host.runStaticQuery("0", "{ site { siteMetadata { title } } }"),
        hash,
      }),
    )
  }
  dev.handle(req, res, () => html(res, 404, "<h1>the host's 404</h1>"))
})
dev = await develop({ directory: process.cwd(), embedded: { server } })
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

  it("passes on URLs without a page when the site has no 404 page", async () => {
    const response = await get("/nope/")
    expect(response.status).toBe(404)
    expect(await response.text()).toContain("the host's 404")
    expect((await get("/page-data/nope/page-data.json", "*/*")).status).toBe(404)
    const pageData = await (await get("/page-data/about/page-data.json", "*/*")).json()
    expect(pageData.path).toBe("/about/")
  })

  it("gives the host its pages and data layer", async () => {
    const state = await (await get("/__test", "*/*")).json()
    expect(state.hasPage).toEqual({
      "/": true,
      "/about": true,
      "/about/": true,
      // (a client-only route)
      "/app/a/b": true,
      "/nope/": false,
      "/host-page/": false,
    })
    expect(state.query).toEqual({ data: { allNote: { nodes: [{ text: "first" }] } } })
    expect(state.badQuery.data).toBeUndefined()
    expect(state.badQuery.errors[0].message).toContain('Cannot query field "nope"')
    expect(state.site).toMatchObject({
      directory: fs.realpathSync(dir),
      publicDir: path.join(fs.realpathSync(dir), "public"),
      trailingSlash: "always",
      prefixPaths: false,
      pagesDirs: [path.join(fs.realpathSync(dir), "src/pages")],
    })
    expect(state.pages).toEqual(expect.arrayContaining(["/", "/about/", "/app/[...]/"]))
    expect(state.staticQueryOfUnknownHash.errors[0].message).toContain("did not extract it")
    expect(state.staticQueryByText).toEqual({
      data: { site: { siteMetadata: { title: "Embedded" } } },
    })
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
      // the host's page: its marker for page-data makes `<Link>` load the document
      await page.click("#to-host")
      await page.waitForFunction(
        () => document.querySelector("h1")?.textContent === "the host's page",
      )
      expect(await page.evaluate(() => (window as any).__sameDocument)).toBeUndefined()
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
    execFileSync(process.execPath, ["build.mjs", hosted ? "hosted" : "plain"], {
      cwd: dir,
      stdio: "pipe",
    })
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
