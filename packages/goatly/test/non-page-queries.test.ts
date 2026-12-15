import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { actionsFor, freshState, runTransforms } from "./helpers"
import { store } from "../src/node/redux"
import { reporter } from "../src/node/reporter"
import { buildSchema } from "../src/node/schema"
import { compileFiles } from "../src/node/query/compile"
import { goatlyTransformPlugins, goatlyVitePlugin } from "../src/node/vite/plugin"
import { slash } from "../src/node/utils/paths"

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "goatly-non-page-")))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

const withQuery = (name: string) => `import { graphql } from "gatsby"
export default function ${name}() { return null }
export const query = graphql\`query ${name} { allPost { totalCount } }\`
`

let siteCount = 0
/** a site with a used and an unused template, and a component that exports a query */
function site() {
  const dir = path.join(root, `site-${siteCount++}`)
  const files = {
    post: path.join(dir, "src/templates/post.js"),
    unused: path.join(dir, "src/templates/unused.js"),
    header: path.join(dir, "src/components/header.js"),
  }
  for (const [name, file] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, withQuery(name))
  }
  store.dispatch({ type: "SET_PROGRAM", payload: { directory: dir } } as any)
  return { dir, ...files }
}

let pageCount = 0
function createPage(component: string) {
  actionsFor("site", "createPages").createPage({ path: `/p${pageCount++}/`, component })
}

/** the Vite plugin's transform of a module, as in the client or SSR build */
function transform(file: string) {
  const ctx = {
    command: "build" as const,
    buildHash: "x",
    devSSR: false,
    getStaticQueryResult: () => null,
  }
  const plugins = [goatlyVitePlugin(ctx), ...goatlyTransformPlugins(ctx)]
  const context = {
    environment: { config: { consumer: "client" } },
    error(e: Error) {
      throw e
    },
  }
  return runTransforms(plugins, context, fs.readFileSync(file, "utf8"), slash(file))
}

type Spy = { mock: { calls: unknown[][] } }
let warn: Spy
let verbose: Spy
beforeEach(() => {
  freshState()
  warn = vi.spyOn(reporter, "warn").mockImplementation(() => {})
  verbose = vi.spyOn(reporter, "verbose").mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

const messages = (spy: Spy) => spy.mock.calls.map((c) => String(c[0]))

describe("exported queries outside page components", () => {
  it("are not a warning when queries are extracted: e.g. a template that no page uses", async () => {
    const s = site()
    createPage(s.post)
    await actionsFor("src").createNode({
      id: "a",
      parent: null,
      children: [],
      internal: { type: "Post", contentDigest: "a" },
    })
    await buildSchema()
    const result = await compileFiles([s.post, s.unused, s.header], [s.post])
    expect(result.errors).toBe(0)
    expect([...result.pageQueries.keys()]).toEqual([slash(s.post)])
    expect(warn).not.toHaveBeenCalled()
    // (with --verbose: once per file and process, as query extraction runs again in develop)
    expect(messages(verbose).filter((m) => m.includes("exported query"))).toEqual([
      `No page uses "${slash(s.unused)}" as its component: its exported query is not run.`,
      `No page uses "${slash(s.header)}" as its component: its exported query is not run.`,
    ])
    await compileFiles([s.post, s.unused, s.header], [s.post])
    expect(messages(verbose).filter((m) => m.includes("exported query"))).toHaveLength(2)
  })

  it("are a warning once the bundles include the module (the site imports it)", async () => {
    const s = site()
    createPage(s.post)
    const out = await transform(s.header)
    expect(out.code).toMatch(/export const query = "\d+"/)
    expect(Object.keys(out).sort()).toEqual(["code", "map"])
    expect(messages(warn)).toEqual([
      `Exported queries are only executed for page components – the query in "${slash(s.header)}" is ignored: the site imports this file, but no page uses it as its component. Use useStaticQuery (or a fragment in the page query) in other components.`,
    ])
    // once per file (the client and SSR builds compile it both)
    await transform(s.header)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it("are not a warning in page components, also when the page got a path through a symlink", async () => {
    const s = site()
    createPage(s.post)
    await transform(s.post)
    const link = path.join(root, `link-${siteCount}`)
    fs.symlinkSync(s.dir, link)
    createPage(path.join(link, "src/templates/unused.js"))
    // (Vite's module ids are real paths)
    await transform(s.unused)
    // a page component with a content file (MDX)
    createPage(`${s.header}?__contentFilePath=${path.join(s.dir, "post.mdx")}`)
    await transform(s.header)
    expect(warn).not.toHaveBeenCalled()
  })

  it("are only the exported page queries, of the site's own files", async () => {
    const s = site()
    const file = path.join(s.dir, "src/components/other.js")
    fs.writeFileSync(
      file,
      `import { graphql, useStaticQuery } from "gatsby"
const notExported = graphql\`query NotExported { site { id } }\`
export const fragment = graphql\`fragment SiteId on Site { id }\`
export default function Other() { return useStaticQuery(graphql\`{ site { id } }\`) }
`,
    )
    await transform(file)
    const dependency = path.join(s.dir, "node_modules/lib/index.js")
    fs.mkdirSync(path.dirname(dependency), { recursive: true })
    fs.writeFileSync(dependency, withQuery("Lib"))
    await transform(dependency)
    expect(warn).not.toHaveBeenCalled()
  })
})
