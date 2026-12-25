import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it, vi } from "vitest"
import {
  createPageCreatorPlugin,
  createPath,
  derivePath,
  getMatchPath,
  ignorePath,
  validateCollectionPath,
  validatePath,
  validatePathQuery,
} from "../src/node/internal-plugins/page-creator"
import { store } from "../src/node/redux"
import { freshState } from "./helpers"

describe("page creator (src/pages)", () => {
  it("creates paths from file names", () => {
    expect(createPath("index.tsx")).toBe("/")
    expect(createPath("about.tsx")).toBe("/about/")
    expect(createPath("blog/index.js")).toBe("/blog/")
    expect(createPath("blog/post.js", false)).toBe("/blog/post")
  })
  it("ignores private, test and declaration files", () => {
    expect(validatePath("_layout.tsx")).toBe(false)
    expect(validatePath("template-post.js")).toBe(false)
    expect(validatePath("about.test.tsx")).toBe(false)
    expect(validatePath("__tests__/a.js")).toBe(false)
    expect(validatePath("types.d.ts")).toBe(false)
    expect(validatePath("about.tsx")).toBe(true)
    expect(ignorePath("drafts/a.tsx", ["drafts/**"])).toBe(true)
  })
  it("creates match paths for client-only routes", () => {
    expect(getMatchPath("/users/[id]/")).toBe("/users/:id")
    expect(getMatchPath("/app/[...]/")).toBe("/app/*")
    expect(getMatchPath("/app/[...rest]/")).toBe("/app/*rest")
    expect(getMatchPath("/about/")).toBeUndefined()
  })
  it("derives collection route paths (File System Route API)", () => {
    const node = {
      id: "1",
      fields: { slug: "/Hello World/" },
      frontmatter: { title: "Hello World!" },
      parent: { name: "my-file" },
    }
    expect(derivePath("{MarkdownRemark.frontmatter__title}.tsx", node).derivedPath).toBe(
      "hello-world",
    )
    expect(derivePath("blog/{MarkdownRemark.fields__slug}.tsx", node).derivedPath).toBe(
      "blog/hello-world/",
    )
    expect(derivePath("{MarkdownRemark.parent__(File)__name}.tsx", node).derivedPath).toBe(
      "my-file",
    )
  })

  // goatly slugifies with @sindresorhus/slugify 4.x. The Gatsby values come from Gatsby 5.16's own
  // derive-path.js (gatsby-plugin-page-creator@5.16.0, which uses @sindresorhus/slugify 1.x):
  // derivePath(..., gatsby = true) gives them where it can (`exact`), for the warning about changed URLs
  it("slugifies collection values with slugify 4.x, and knows Gatsby's (1.x) URL where it can", () => {
    // value, goatly, Gatsby (undefined: not known without slugify 1.x)
    const cases: [unknown, string, string | undefined][] = [
      ["Don't Panic", "dont-panic", "don-t-panic"],
      ["the 90's", "the-90s", "the-90-s"],
      ["It's 5 o'clock", "its-5-o-clock", "it-s-5-o-clock"],
      ["rock'n'roll", "rock-n-roll", "rock-n-roll"],
      ["a`b", "a-b", "a-b"],
      ["Don’t Panic", "dont-panic", "don-t-panic"],
      ["REST APIs", "rest-apis", "rest-ap-is"],
      ["URLs and URIs", "urls-and-uris", "ur-ls-and-ur-is"],
      ["PDFs2go", "pdfs2go", "pd-fs2go"],
      ["iPhone XS's battery", "i-phone-xss-battery", "i-phone-xs-s-battery"],
      ["Œuvre", "oeuvre", "oeuvre"],
      ["Über Größe", "ueber-groesse", "ueber-groesse"],
      ["Łódź", "lodz", "lodz"],
      ["C++ & Rust", "c-and-rust", "c-and-rust"],
      ["Щука и ёж", "schuka-i-yozh", undefined], // 1.x: shhuka-i-yozh
      ["€100 deals", "e100-deals", undefined], // 1.x: 100-deals
      ["ÜBERall", "uebe-rall", undefined], // 1.x: ue-be-rall
      ["你好", "index", "index"],
      [42, "42", "42"],
    ]
    for (const [title, current, gatsby] of cases) {
      const derive = (g: boolean) =>
        derivePath("{Post.title}.tsx", { title }, undefined, undefined, g)
      expect(derive(false).derivedPath, String(title)).toBe(current)
      const { derivedPath, exact } = derive(true)
      expect(exact ? derivedPath : undefined, `${String(title)} (Gatsby)`).toBe(gatsby)
    }
    const slug = (s: string, g = false) =>
      derivePath("blog/{Post.fields__slug}.tsx", { fields: { slug: s } }, undefined, undefined, g)
    expect(slug("/Don't/Stop/").derivedPath).toBe("blog/dont/stop/")
    expect(slug("/Don't/Stop/", true).derivedPath).toBe("blog/don-t/stop/")
    expect(slug("/2020/REST APIs/").derivedPath).toBe("blog/2020/rest-apis/")
    // with the slugify option, as Gatsby passes it to 1.x
    const options = (o: object, title: string) =>
      derivePath("{Post.title}.tsx", { title }, o as any, undefined, true).derivedPath
    expect(options({ separator: "_", lowercase: false }, "Don't Panic")).toBe("Don_t_Panic")
    expect(options({ decamelize: false }, "REST APIs")).toBe("rest-apis")
  })

  it("passes the slugify plugin option to slugify, like Gatsby", () => {
    const cases: [Record<string, unknown>, string, string][] = [
      [{ separator: "_" }, "Don't Panic", "dont_panic"],
      [{ lowercase: false }, "REST APIs", "REST-APIs"],
      [{ customReplacements: [["&", " or "]] }, "C++ & Rust", "c-or-rust"],
      [{ preserveLeadingUnderscore: true }, "_Draft Œuvre", "_draft-oeuvre"],
    ]
    for (const [options, title, expected] of cases) {
      const derive = () => derivePath("{Post.title}.tsx", { title }, options).derivedPath
      expect(derive(), JSON.stringify(options)).toBe(expected)
      expect(derive(), "cached").toBe(expected)
    }
    expect(derivePath("{Post.title}.tsx", { title: "Don't Panic" }).derivedPath).toBe("dont-panic")
    // the option is not validated (neither is it in Gatsby): a non-object value is ignored
    expect(derivePath("{Post.title}.tsx", { title: "Don't Panic" }, true as any).derivedPath).toBe(
      "dont-panic",
    )
  })
})

describe("gatsbyPath", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-gatsby-path-"))
  for (const file of ["blog/{Post.title}.tsx", "{Post.title}/[...sku].tsx"]) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), "export default () => null\n")
  }
  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true })
    freshState()
  })

  async function resolver(trailingSlash: "always" | "never" | "ignore") {
    freshState()
    store.dispatch({
      type: "SET_SITE_CONFIG",
      payload: { ...store.getState().config, trailingSlash },
    })
    const plugin: any = createPageCreatorPlugin({ path: dir })
    await plugin.module.onPluginInit()
    const { gatsbyPath } = plugin.module.setFieldsOnGraphQLNodeType({ type: { name: "Post" } })
    return (filePath: string, context?: object): Promise<string> =>
      gatsbyPath.resolve({ id: "1", title: "Don't Panic" }, { filePath }, context)
  }

  // the arguments of Gatsby 5.16's gatsbyPath resolver; the paths equal those of the created pages
  // (Gatsby's are /blog/don-t-panic/ and so on: it slugifies with @sindresorhus/slugify 1.x)
  it("returns the path of the page created for the node", async () => {
    const always = await resolver("always")
    expect(await always("/blog/{Post.title}")).toBe("/blog/dont-panic/")
    expect(await always("/{Post.title}/[...sku]")).toBe("/dont-panic/[...sku]/")
    const never = await resolver("never")
    expect(await never("/blog/{Post.title}")).toBe("/blog/dont-panic")
    expect(await never("/{Post.title}/[...sku]")).toBe("/dont-panic/[...sku]")
    const ignore = await resolver("ignore")
    expect(await ignore("/blog/{Post.title}")).toBe("/blog/dont-panic")
    expect(await ignore("/{Post.title}/[...sku]")).toBe("/dont-panic/[...sku]")
  })

  // Gatsby's resolver reads values with nodeModel.getFieldValue: fields of linked nodes, @proxy
  // and custom resolvers give the same path as the page created from the query results
  it("resolves the values through the schema", async () => {
    const always = await resolver("always")
    const values: Record<string, unknown> = { "author.name": "Jane Doe", title: "Resolved Title" }
    const nodeModel = { getFieldValue: async (_node: unknown, key: string) => values[key] }
    expect(await always("/posts/{Post.author__name}", { nodeModel })).toBe("/posts/jane-doe/")
    expect(await always("/blog/{Post.title}", { nodeModel })).toBe("/blog/resolved-title/")
    // the raw node's values when the schema has none
    const none = { nodeModel: { getFieldValue: async () => undefined } }
    expect(await always("/blog/{Post.title}", none)).toBe("/blog/dont-panic/")
  })
})

describe("collection route URLs that differ from Gatsby's", () => {
  it("warns about the pages whose old URL has no page and no redirect", async () => {
    freshState()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-slug-changes-"))
    fs.writeFileSync(path.join(dir, "{Post.title}.tsx"), "export default () => null\n")
    store.dispatch({ type: "SET_PROGRAM", payload: { directory: path.dirname(dir) } })
    const titles = ["Don't Panic", "Hello", "REST APIs", "URLs", "Хорошо"]
    const graphql = async () => ({
      data: { allPost: { nodes: titles.map((title, i) => ({ id: String(i), title })) } },
    })
    const createPage = (page: any) =>
      store.dispatch({ type: "CREATE_PAGE", payload: { ...page, pluginCreatorId: "" } })
    const reporter = { panic: vi.fn(), panicOnBuild: vi.fn(), warn: vi.fn() }
    const plugin: any = createPageCreatorPlugin({ path: dir })
    await plugin.module.createPages({ actions: { createPage }, graphql, reporter })
    // the site's createPages: a redirect for one old URL, a page at another
    store.dispatch({
      type: "CREATE_REDIRECT",
      payload: { fromPath: "/rest-ap-is", toPath: "/rest-apis/" },
    })
    createPage({ path: "/ur-ls/", component: path.join(dir, "{Post.title}.tsx"), context: {} })
    expect(reporter.warn).not.toHaveBeenCalled()
    await plugin.module.createPagesStatefully({ actions: { createPage }, reporter })
    expect(reporter.warn).toHaveBeenCalledTimes(2)
    const message: string = reporter.warn.mock.calls[0][0]
    expect(message).toMatch(/^1 collection route page has another URL than in Gatsby:\n/)
    expect(message).toContain(
      `  ${path.basename(dir)}/{Post.title}.tsx: /don-t-panic/ → /dont-panic/\n`,
    )
    expect(message).not.toMatch(/hello|rest-ap|ur-ls|khorosho/)
    // a value with letters that 4.x transliterates otherwise: the old URL is not known
    const unknown: string = reporter.warn.mock.calls[1][0]
    expect(unknown).toMatch(/^1 collection route page may have another URL than in Gatsby:\n/)
    expect(unknown).toContain(`  ${path.basename(dir)}/{Post.title}.tsx: /khorosho/\n`)
    // develop runs createPages again: a URL is reported once
    await plugin.module.createPages({ actions: { createPage }, graphql, reporter })
    expect(reporter.warn).toHaveBeenCalledTimes(2)
    fs.rmSync(dir, { recursive: true, force: true })
    freshState()
  })
})

describe("collection route params", () => {
  it("come from file names with characters that are special in regular expressions", async () => {
    freshState()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-route-params-"))
    for (const name of ["c++-{Post.title}.tsx", "(v1)-{Post.title}.tsx"])
      fs.writeFileSync(path.join(dir, name), "export default () => null\n")
    const createPage = vi.fn()
    const graphql = async () => ({ data: { allPost: { nodes: [{ id: "1", title: "A" }] } } })
    const reporter = { panic: vi.fn(), panicOnBuild: vi.fn() }
    const plugin: any = createPageCreatorPlugin({ path: dir })
    await plugin.module.createPages({ actions: { createPage }, graphql, reporter })
    const params = createPage.mock.calls.map(([page]) => [page.path, page.context.__params])
    expect(Object.fromEntries(params)).toEqual({
      "/c++-a/": { title: "a" },
      "/(v1)-a/": { title: "a" },
    })
    fs.rmSync(dir, { recursive: true, force: true })
  })
})

// the errors of Gatsby's page creator, instead of wrong URLs or raw GraphQL errors
describe("page creator errors", () => {
  it("checks collection route file names and gatsbyPath arguments", () => {
    expect(validateCollectionPath("blog/{Post.fields__slug}.tsx")).toBeUndefined()
    expect(validateCollectionPath("{Post.parent__(File)__name}.tsx")).toBeUndefined()
    expect(validateCollectionPath("blog/{Post.fields.slug}.tsx")).toMatch(
      /\{Model.field__subfield\}/,
    )
    expect(validatePathQuery("/blog/{Post.title}")).toBeUndefined()
    for (const bad of [
      "blog/{Post.title}",
      "/blog/{Post.title}.tsx",
      "/src/pages/a",
      "/blog/index",
    ])
      expect(validatePathQuery(bad)).toMatch(/^PageCreator:/)
  })

  it("creates no page for a node without the value, and reports it", async () => {
    freshState()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-page-creator-"))
    fs.writeFileSync(path.join(dir, "{Post.title}.tsx"), "export default () => null\n")
    const createPage = vi.fn()
    const reporter = { panic: vi.fn(), panicOnBuild: vi.fn() }
    const graphql = async () => ({
      data: { allPost: { nodes: [{ id: "1", title: "A" }, { id: "2" }] } },
    })
    const plugin: any = createPageCreatorPlugin({ path: dir })
    await plugin.module.createPages({ actions: { createPage }, graphql, reporter })
    expect(createPage.mock.calls.map(([page]) => page.path)).toEqual(["/a/"])
    expect(reporter.panicOnBuild.mock.calls[0][0].context.sourceMessage).toMatch(/id: 2/)
    // a configured path must exist (pathCheck)
    createPageCreatorPlugin({ path: path.join(dir, "missing") }).module.createPagesStatefully!({
      actions: { createPage },
      reporter,
    } as any)
    expect(reporter.panic.mock.calls[0][0].context.sourceMessage).toMatch(/does not exist/)
    fs.rmSync(dir, { recursive: true, force: true })
  })
})
