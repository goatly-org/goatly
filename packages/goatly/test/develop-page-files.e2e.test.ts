import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { stopProcess, waitForOutput, removeSite, freePort } from "./e2e-helpers"

/**
 * Page files added or removed while `gatsby develop` runs. Develop then runs createPagesStatefully
 * again (gatsby-plugin-page-creator creates the pages of src/pages there), followed by its
 * createPages refresh, which deletes the pages createPages didn't create again – the stateful ones
 * must not be among them, nor /404.html, which prod-404-500 mirrors from the 404 page only once.
 * The same for the 404 page of the section /de (`notFoundPages`) and its mirror /de/404.html, which
 * unknown URLs under /de get – or the site's 404 page while the section has none.
 */

const pkgDir = path.resolve(import.meta.dirname, "..")
const bin = path.join(pkgDir, "bin/goatly.js")
const PORT = await freePort()

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "page-files-site", private: true, type: "module" }),
  // .mdx pages (as with @mdx-js/rollup, here compiled to a component returning the file's text)
  "gatsby-config.mjs": `const mdx = {
  name: "mdx-text",
  enforce: "pre",
  transform(code, id) {
    if (id.split("?")[0].endsWith(".mdx"))
      return { code: \`export default function Mdx() { return \${JSON.stringify(code.trim())} }\`, map: null }
  },
}
export default {
  trailingSlash: "always",
  notFoundPages: { "/de": "/de/404/" },
  vite: { plugins: [mdx] },
}
`,
  // pages from createPages next to the ones of src/pages: among them the 404 page and the one of
  // the section /de, which prod-404-500 mirrors to /404.html and /de/404.html
  "gatsby-node.mjs": `import fs from "node:fs"
import path from "node:path"
export const resolvableExtensions = () => [".mdx"]
export const createPages = ({ actions }) => {
  actions.createPage({ path: "/templated/", component: path.resolve("src/templates/page.tsx") })
  if (!fs.existsSync("no-404"))
    actions.createPage({ path: "/404/", component: path.resolve("src/templates/not-found.tsx") })
  if (!fs.existsSync("no-de-404"))
    actions.createPage({ path: "/de/404/", component: path.resolve("src/templates/not-found-de.tsx") })
}
`,
  "src/templates/page.tsx": "export default function Templated() { return <h1>templated</h1> }\n",
  "src/templates/not-found.tsx":
    "export default function NotFound() { return <h1>not found</h1> }\n",
  "src/templates/not-found-de.tsx":
    "export default function NichtGefunden() { return <h1>nicht gefunden</h1> }\n",
  "src/pages/index.tsx": "export default function Index() { return <h1>index</h1> }\n",
  "src/pages/about.tsx": "export default function About() { return <h1>about</h1> }\n",
}

function createSite(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-page-files-"))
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

describe("e2e: develop with page files added and removed", () => {
  let dir: string
  let child: ChildProcess | undefined
  const status = async (pathname: string) =>
    (await fetch(`http://localhost:${PORT}${pathname}`, { headers: { accept: "text/html" } }))
      .status
  const statuses = async (...pathnames: string[]) =>
    Object.fromEntries(await Promise.all(pathnames.map(async (p) => [p, await status(p)])))
  /** status and heading of the page served for `pathname` */
  const served = async (pathname: string) => {
    const res = await fetch(`http://localhost:${PORT}${pathname}`, {
      headers: { accept: "text/html" },
    })
    return { status: res.status, h1: /<h1>(.*?)<\/h1>/.exec(await res.text())?.[1] }
  }
  /** the sections' 404 pages the browser gets (virtual:goatly/not-found-pages) */
  const browserNotFoundPages = async () => {
    const url = `http://localhost:${PORT}/@id/__x00__virtual:goatly/not-found-pages`
    return JSON.parse(/export default (.*)/.exec(await (await fetch(url)).text())![1]!)
  }

  beforeAll(async () => {
    dir = createSite()
    child = spawn(process.execPath, [bin, "develop", "-p", String(PORT)], {
      cwd: dir,
      stdio: "pipe",
    })
    await waitForOutput(child, "/___graphql", "dev server")
  })
  afterAll(async () => {
    await stopProcess(child)
    removeSite(dir)
  })

  const others = {
    "/": 200,
    "/about/": 200,
    "/templated/": 200,
    "/404.html": 200,
    "/de/404/": 200,
    "/de/404.html": 200,
  }

  it("answers a URL that cannot be decoded with the 404 page", async () => {
    // (Vite's HTML transform throws for the URL of such a document)
    expect(await served("/100%")).toEqual({ status: 404, h1: "not found" })
    expect(await served("/de/a%zz/")).toEqual({ status: 404, h1: "nicht gefunden" })
  })

  it("keeps serving the other pages and serves the added page until its file is removed", async () => {
    expect(await statuses(...Object.keys(others), "/added/")).toEqual({ ...others, "/added/": 404 })

    const added = path.join(dir, "src/pages/added.tsx")
    fs.writeFileSync(added, "export default function Added() { return <h1>added</h1> }\n")
    await expect.poll(() => status("/added/"), { timeout: 15_000 }).toBe(200)
    expect(await statuses(...Object.keys(others))).toEqual(others)

    fs.rmSync(added)
    await expect.poll(() => status("/added/"), { timeout: 15_000 }).toBe(404)
    expect(await statuses(...Object.keys(others))).toEqual(others)
  })

  it("does the same for page files of resolvable extensions (.mdx)", async () => {
    const added = path.join(dir, "src/pages/notes.mdx")
    fs.writeFileSync(added, "notes from mdx\n")
    await expect.poll(() => status("/notes/"), { timeout: 15_000 }).toBe(200)
    const html = await (await fetch(`http://localhost:${PORT}/notes/`)).text()
    expect(html).toContain("notes from mdx")
    expect(await statuses(...Object.keys(others))).toEqual(others)

    fs.rmSync(added)
    await expect.poll(() => status("/notes/"), { timeout: 15_000 }).toBe(404)
    expect(await statuses(...Object.keys(others))).toEqual(others)
  })

  it("deletes /de/404.html with the section's 404 page it mirrors", async () => {
    const german = { status: 404, h1: "nicht gefunden" }
    const english = { status: 404, h1: "not found" }
    const deEntry = [{ prefix: "/de", path: "/de/404.html", source: "/de/404/" }]
    expect(await served("/de/x/")).toEqual(german)
    expect(await served("/x/")).toEqual(english)
    expect(await browserNotFoundPages()).toEqual(deEntry)

    // createPages stops creating /de/404/; a page file added afterwards makes develop refresh pages
    fs.writeFileSync(path.join(dir, "no-de-404"), "")
    fs.writeFileSync(path.join(dir, "src/pages/c.tsx"), "export default () => <h1>c</h1>\n")
    await expect.poll(() => status("/c/"), { timeout: 15_000 }).toBe(200)
    // (polled too: createPagesStatefully creates /c/ before the createPages refresh deletes pages)
    await expect
      .poll(() => statuses("/de/404/", "/de/404.html"), { timeout: 15_000 })
      .toEqual({ "/de/404/": 404, "/de/404.html": 404 })
    // the section has no 404 page anymore: the site's
    expect(await served("/de/x/")).toEqual(english)
    expect(await browserNotFoundPages()).toEqual([])
    expect(await statuses("/", "/about/", "/404.html")).toEqual({
      "/": 200,
      "/about/": 200,
      "/404.html": 200,
    })

    fs.rmSync(path.join(dir, "no-de-404"))
    fs.writeFileSync(path.join(dir, "src/pages/d.tsx"), "export default () => <h1>d</h1>\n")
    await expect.poll(() => status("/d/"), { timeout: 15_000 }).toBe(200)
    await expect
      .poll(() => statuses("/de/404/", "/de/404.html"), { timeout: 15_000 })
      .toEqual({ "/de/404/": 200, "/de/404.html": 200 })
    expect(await served("/de/x/")).toEqual(german)
    expect(await served("/x/")).toEqual(english)
    expect(await browserNotFoundPages()).toEqual(deEntry)
    expect(await statuses(...Object.keys(others))).toEqual(others)
  })

  it("deletes /404.html with the 404 page it mirrors", async () => {
    // createPages stops creating /404/; a page file added afterwards makes develop refresh pages
    fs.writeFileSync(path.join(dir, "no-404"), "")
    fs.writeFileSync(path.join(dir, "src/pages/a.tsx"), "export default () => <h1>a</h1>\n")
    await expect.poll(() => status("/a/"), { timeout: 15_000 }).toBe(200)
    expect(await statuses("/404/", "/404.html")).toEqual({ "/404/": 404, "/404.html": 404 })
    // the section /de keeps its 404 page; other unknown URLs get develop's 404 page
    expect(await statuses("/de/404/", "/de/404.html")).toEqual({
      "/de/404/": 200,
      "/de/404.html": 200,
    })
    expect(await served("/de/x/")).toEqual({ status: 404, h1: "nicht gefunden" })
    expect(await served("/x/")).toEqual({ status: 404, h1: "404: page not found" })

    fs.rmSync(path.join(dir, "no-404"))
    fs.writeFileSync(path.join(dir, "src/pages/b.tsx"), "export default () => <h1>b</h1>\n")
    await expect.poll(() => status("/b/"), { timeout: 15_000 }).toBe(200)
    expect(await statuses("/404/", "/404.html")).toEqual({ "/404/": 200, "/404.html": 200 })
  })
})
