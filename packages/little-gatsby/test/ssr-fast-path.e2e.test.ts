import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

/**
 * Builds render a page with `renderToString` first and render it again on the stream path
 * (`renderToPipeableStream`, which waits for Suspense) only when it suspends, throws or the stream
 * could write it differently. The same site is built with the fast path and with
 * `LITTLE_GATSBY_SSR_FAST_PATH=false` (every page on the stream path, as in develop): the output
 * must be the same, with React 18 and 19.
 */

const pkgDir = path.resolve(import.meta.dirname, "..")
const bin = path.join(pkgDir, "bin/little-gatsby.js")

/** pages per template */
function pageCounts(major: number): Record<string, number> {
  return {
    plain: 2,
    lazy: 3,
    ...(major >= 19 ? { use: 5 } : {}),
    "no-boundary": 2,
    redirect: 1,
    "redirect-boundary": 1,
    large: 4,
    "large-fallback": 2,
    "small-boundary": 2,
  }
}

const layout = (name: string, body: string) => `import React, { Suspense } from "react"
import { Styled } from "../sheet"
${body}
export const Head = ({ pageContext }) => (
  <>
    <html lang="de" />
    <title>{\`${name} \${pageContext.i}\`}</title>
  </>
)
`

function siteFiles(major: number): Record<string, string> {
  return {
    "package.json": JSON.stringify({ name: "ssr-fast-path-site", private: true, type: "module" }),
    "gatsby-config.mjs": `export default {
  siteMetadata: { title: "Fast path" },
  trailingSlash: "always",
  // one render thread: the expected render counts below are per thread
  renderWorkers: 1,
  plugins: ["sheet-plugin"],
}
`,
    "gatsby-node.mjs": `import path from "node:path"
const pages = ${JSON.stringify(pageCounts(major))}
export const createPages = ({ actions }) => {
  for (const [name, count] of Object.entries(pages))
    for (let i = 0; i < count; i++)
      actions.createPage({ path: \`/\${name}/\${i}/\`, component: path.resolve(\`src/templates/\${name}.js\`), context: { i } })
}
`,
    "plugins/sheet-plugin/package.json": JSON.stringify({ name: "sheet-plugin", version: "1.0.0" }),
    // like gatsby-plugin-styled-components: a style sheet per page, created in wrapRootElement and
    // written in onRenderBody; and a log of the page renders (wrapPageElement runs once per render)
    "plugins/sheet-plugin/gatsby-ssr.js": `import fs from "node:fs"
import path from "node:path"
import { jsx } from "react/jsx-runtime"
import { SheetContext } from "../../src/sheet"
const sheets = new Map()
export const wrapRootElement = ({ element, pathname }) => {
  const sheet = []
  sheets.set(pathname, sheet)
  return jsx(SheetContext.Provider, { value: sheet, children: element })
}
export const wrapPageElement = ({ element, props }) => {
  fs.appendFileSync(path.resolve("render-log.txt"), props.location.pathname + "\\n")
  return element
}
export const onRenderBody = ({ pathname, setHeadComponents }) => {
  const sheet = sheets.get(pathname)
  sheets.delete(pathname)
  if (sheet)
    setHeadComponents([jsx("style", { id: "test-sheet", dangerouslySetInnerHTML: { __html: sheet.join("") } }, "sheet")])
}
`,
    "src/sheet.js": `import { createContext, useContext } from "react"
export const SheetContext = createContext(null)
/** adds its rule to the page's sheet while rendering, like a styled component */
export function Styled({ rule, children = null }) {
  const sheet = useContext(SheetContext)
  if (sheet) sheet.push(rule)
  return children
}
`,
    "src/components/lazy-part.js": `export default function LazyPart({ i }) {
  return <section className="lazy">Lazy part {i}</section>
}
`,
    "src/components/lazy-other.js": `export default function LazyOther({ i }) {
  return <section className="other">Lazy without a boundary {i}</section>
}
`,
    // never suspends
    "src/templates/plain.js": layout(
      "Plain",
      `export default function Plain({ pageContext }) {
  return (
    <main>
      <Styled rule=".outer{}" />
      <Suspense fallback={<p>never</p>}>
        <Styled rule=".inner{}" />
        <p>resolved {pageContext.i}</p>
      </Suspense>
    </main>
  )
}`,
    ),
    // React.lazy in a boundary: suspends the first time only
    "src/templates/lazy.js": layout(
      "Lazy",
      `const LazyPart = React.lazy(() => import("../components/lazy-part"))
export default function Lazy({ pageContext }) {
  return (
    <main>
      <Styled rule=".outer{}" />
      <Suspense fallback={<p>loading</p>}>
        <Styled rule=".inner{}" />
        <LazyPart i={pageContext.i} />
      </Suspense>
    </main>
  )
}`,
    ),
    // use() with data of each page in a boundary: suspends every time
    ...(major >= 19
      ? {
          "src/templates/use.js": layout(
            "Use",
            `import { graphql, useStaticQuery } from "gatsby"
const promises = new Map()
function load(i) {
  if (!promises.has(i)) promises.set(i, new Promise((resolve) => setTimeout(() => resolve(\`data \${i}\`), 5)))
  return promises.get(i)
}
function Data({ i }) {
  return <p className="data">{React.use(load(i))}</p>
}
export default function Use({ pageContext }) {
  const { site } = useStaticQuery(graphql\`{ site { siteMetadata { title } } }\`)
  return (
    <main>
      <h1>{site.siteMetadata.title}</h1>
      <Styled rule=".outer{}" />
      <Suspense fallback={<p>loading</p>}>
        <Styled rule=".inner{}" />
        <Data i={pageContext.i} />
      </Suspense>
    </main>
  )
}`,
          ),
        }
      : {}),
    // React.lazy outside of any boundary: renderToString throws
    "src/templates/no-boundary.js": layout(
      "No boundary",
      `const LazyOther = React.lazy(() => import("../components/lazy-other"))
export default function NoBoundary({ pageContext }) {
  return (
    <main>
      <Styled rule=".outer{}" />
      <LazyOther i={pageContext.i} />
    </main>
  )
}`,
    ),
    // a router redirect outside of any boundary: the page has no body
    "src/templates/redirect.js": layout(
      "Redirect",
      `import { Redirect } from "@reach/router"
export default function RedirectPage() {
  return <main><Redirect to="/plain/0/" /></main>
}`,
    ),
    // a router redirect in a boundary: the boundary is left to the client (its fallback)
    "src/templates/redirect-boundary.js": layout(
      "Redirect in a boundary",
      `import { Redirect } from "@reach/router"
export default function RedirectBoundary() {
  return (
    <main>
      <Suspense fallback={<p>redirecting</p>}>
        <Redirect to="/plain/0/" />
      </Suspense>
    </main>
  )
}`,
    ),
    // a large page with a boundary that completes: react-dom 19's stream moves it to the end
    "src/templates/large.js": layout(
      "Large",
      `export default function Large({ pageContext }) {
  return (
    <main>
      <p>{"intro ü€😀 ".repeat(600)}</p>
      <Suspense fallback={<p>never</p>}>
        <p>{\`boundary \${pageContext.i} \`.repeat(500)}</p>
      </Suspense>
    </main>
  )
}`,
    ),
    // a small page whose boundary has more than 500 bytes: react-dom 19's stream also renders its
    // large fallback and counts it, and then moves the boundary to the end
    "src/templates/large-fallback.js": layout(
      "Large fallback",
      `export default function LargeFallback({ pageContext }) {
  return (
    <main>
      <p>{"intro ".repeat(500)}</p>
      <Suspense fallback={<p>{"skeleton ".repeat(1200)}</p>}>
        <p>{\`boundary \${pageContext.i} \`.repeat(60)}</p>
      </Suspense>
    </main>
  )
}`,
    ),
    // a large page with a small boundary: written in place
    "src/templates/small-boundary.js": layout(
      "Small boundary",
      `export default function SmallBoundary({ pageContext }) {
  return (
    <main>
      <p>{"intro ü€😀 ".repeat(1000)}</p>
      <Suspense fallback={<p>{"skeleton ".repeat(1000)}</p>}>
        <p>small {pageContext.i}</p>
      </Suspense>
    </main>
  )
}`,
    ),
  }
}

/** A site in a temporary directory, with the node_modules of a fixture (its React). */
function createSite(major: number, modules: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `lg-ssr-fast-path-${major}-`))
  fs.symlinkSync(fs.realpathSync(modules), path.join(dir, "node_modules"), "dir")
  for (const [file, content] of Object.entries(siteFiles(major))) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  return dir
}

const build = (dir: string, env: Record<string, string> = {}) =>
  execFileSync(process.execPath, [bin, "build"], {
    cwd: dir,
    encoding: "utf8",
    stdio: "pipe",
    env: { ...process.env, LITTLE_GATSBY_SILENT: "1", ...env },
  })

function listFiles(dir: string, rel = ""): string[] {
  return fs
    .readdirSync(path.join(dir, rel), { withFileTypes: true })
    .flatMap((e) =>
      e.isDirectory() ? listFiles(dir, path.join(rel, e.name)) : [path.join(rel, e.name)],
    )
    .sort()
}

/** renders per page path, from the site's render log */
function renderCounts(dir: string): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const line of fs.readFileSync(path.join(dir, "render-log.txt"), "utf8").split("\n"))
    if (line) counts[line] = (counts[line] ?? 0) + 1
  return counts
}
/** the render counts of a template's pages, sorted */
const countsOf = (counts: Record<string, number>, template: string) =>
  Object.entries(counts)
    .filter(([p]) => p.startsWith(`/${template}/`))
    .map(([, n]) => n)
    .sort()

const sites: string[] = []
afterAll(() => {
  for (const dir of sites) fs.rmSync(dir, { recursive: true, force: true })
})

const variants = [
  { major: 19, modules: path.join(import.meta.dirname, "fixtures/kitchen-sink/node_modules") },
  { major: 18, modules: path.join(import.meta.dirname, "fixtures/react18/node_modules") },
]

describe.each(variants)("e2e: SSR fast path, React $major", ({ major, modules }) => {
  let fast: string
  let stream: string
  const read = (dir: string, file: string) =>
    fs.readFileSync(path.join(dir, "public", file, "index.html"), "utf8")

  beforeAll(() => {
    fast = createSite(major, modules)
    stream = createSite(major, modules)
    sites.push(fast, stream)
    build(fast)
    build(stream, { LITTLE_GATSBY_SSR_FAST_PATH: "false" })
  })

  it("writes the same files as the stream render", () => {
    const files = listFiles(path.join(fast, "public"))
    expect(files).toEqual(listFiles(path.join(stream, "public")))
    expect(files.filter((f) => f.endsWith(".html"))).toHaveLength(
      Object.values(pageCounts(major)).reduce((a, b) => a + b),
    )
    for (const file of files)
      expect(fs.readFileSync(path.join(fast, "public", file), "utf8"), file).toBe(
        fs.readFileSync(path.join(stream, "public", file), "utf8"),
      )
  })

  it("renders pages that suspend completely", () => {
    for (let i = 0; i < 3; i++) expect(read(fast, `lazy/${i}`)).toContain(`Lazy part <!-- -->${i}`)
    for (let i = 0; i < 2; i++)
      expect(read(fast, `no-boundary/${i}`)).toContain(`Lazy without a boundary <!-- -->${i}`)
    if (major >= 19)
      for (let i = 0; i < 5; i++) {
        const html = read(fast, `use/${i}`)
        expect(html).toContain(`<p class="data">data ${i}</p>`)
        expect(html).toContain("<h1>Fast path</h1>")
        expect(html).toMatch(/<html lang="de"/)
      }
    for (const file of ["lazy/0", "no-boundary/0", "plain/0", "large/0"])
      expect(read(fast, file), file).not.toContain("<!--$!-->")
    // a redirect: no body outside of a boundary, the boundary's fallback in one
    expect(read(fast, "redirect/0")).toContain('<div id="___gatsby"></div>')
    expect(read(fast, "redirect-boundary/0")).toMatch(/<!--\$!-->.*<p>redirecting<\/p>/)
    // react-dom 19's stream writes a large boundary out of place, 18 never does
    for (const file of ["large/3", "large-fallback/1"])
      if (major >= 19) expect(read(fast, file), file).toContain("$RC(")
      else expect(read(fast, file), file).not.toContain("$RC")
    expect(read(fast, "small-boundary/1")).not.toContain("$RC")
  })

  it("starts over what plugins collect in wrapRootElement", () => {
    for (const file of [
      "plain/0",
      "lazy/0",
      "lazy/1",
      "no-boundary/0",
      ...(major >= 19 ? ["use/0", "use/4"] : []),
    ])
      expect(read(fast, file), file).toContain(
        file.startsWith("no-boundary")
          ? '<style id="test-sheet">.outer{}</style>'
          : '<style id="test-sheet">.outer{}.inner{}</style>',
      )
  })

  it("renders a page again only when it has to", () => {
    const counts = renderCounts(fast)
    expect(countsOf(counts, "plain")).toEqual([1, 1])
    // React.lazy suspends once
    expect(countsOf(counts, "lazy")).toEqual([1, 1, 2])
    expect(countsOf(counts, "no-boundary")).toEqual([1, 2])
    expect(countsOf(counts, "redirect")).toEqual([2])
    expect(countsOf(counts, "redirect-boundary")).toEqual([2])
    // after three pages in a row that needed the stream, a template's pages go there directly
    if (major >= 19) {
      expect(countsOf(counts, "use")).toEqual([1, 1, 2, 2, 2])
      expect(countsOf(counts, "large")).toEqual([1, 2, 2, 2])
      expect(countsOf(counts, "large-fallback")).toEqual([2, 2])
    } else {
      expect(countsOf(counts, "large")).toEqual([1, 1, 1, 1])
      expect(countsOf(counts, "large-fallback")).toEqual([1, 1])
    }
    // boundaries of at most 500 bytes stay on the fast path, also on large pages
    expect(countsOf(counts, "small-boundary")).toEqual([1, 1])
    // LITTLE_GATSBY_SSR_FAST_PATH=false: once
    expect(new Set(Object.values(renderCounts(stream)))).toEqual(new Set([1]))
  })
})

describe("e2e: SSR fast path, errors", () => {
  it("fails the page for an error inside a Suspense boundary, as before", () => {
    const dir = createSite(19, variants[0]!.modules)
    sites.push(dir)
    fs.mkdirSync(path.join(dir, "src/pages"))
    fs.writeFileSync(
      path.join(dir, "src/pages/boom.js"),
      `import { Suspense } from "react"
function Boom() {
  throw new Error("boom inside a boundary")
}
export default function Page() {
  return <main><Suspense fallback={<p>loading</p>}><Boom /></Suspense></main>
}
`,
    )
    let output = ""
    try {
      build(dir, { LITTLE_GATSBY_SILENT: "", CI: "1" })
    } catch (e: any) {
      output = `${e.stdout}${e.stderr}`
    }
    expect(output).toMatch(/Building static HTML failed for path "\/boom\/"/)
    expect(output).toMatch(/boom inside a boundary/)
  })
})
