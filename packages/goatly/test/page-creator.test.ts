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

  // Expected values come from Gatsby 5.16's own derive-path.js (gatsby-plugin-page-creator@5.16.0,
  // which uses @sindresorhus/slugify 1.x): slugify 2.x gives other URLs for these values
  it("slugifies collection values like Gatsby (@sindresorhus/slugify 1.x)", () => {
    const cases: [unknown, string][] = [
      ["Don't Panic", "don-t-panic"],
      ["the 90's", "the-90-s"],
      ["a`b", "a-b"],
      ["Don’t Panic", "don-t-panic"],
      ["REST APIs", "rest-ap-is"],
      ["URLs and URIs", "ur-ls-and-ur-is"],
      ["Œuvre", "oeuvre"],
      ["Щука и ёж", "shhuka-i-yozh"],
      ["€100 deals", "100-deals"],
      ["¥ yen", "yen"],
      ["Über Größe", "ueber-groesse"],
      ["C++ & Rust", "c-and-rust"],
      ["你好", "index"],
      [42, "42"],
    ]
    for (const [title, expected] of cases) {
      expect(derivePath("{Post.title}.tsx", { title }).derivedPath, String(title)).toBe(expected)
    }
    const slug = (s: string) => derivePath("blog/{Post.fields__slug}.tsx", { fields: { slug: s } })
    expect(slug("/Don't/Stop/").derivedPath).toBe("blog/don-t/stop/")
    expect(slug("/2020/REST APIs/").derivedPath).toBe("blog/2020/rest-ap-is/")
  })

  it("passes the slugify plugin option to slugify, like Gatsby", () => {
    const cases: [Record<string, unknown>, string, string][] = [
      [{ separator: "_" }, "Don't Panic", "don_t_panic"],
      [{ lowercase: false }, "REST APIs", "REST-AP-Is"],
      [{ decamelize: false }, "REST APIs", "rest-apis"],
      [{ customReplacements: [["'", ""]] }, "Don't Panic", "dont-panic"],
      [{ preserveLeadingUnderscore: true }, "_Draft Œuvre", "_draft-oeuvre"],
    ]
    for (const [options, title, expected] of cases) {
      const derive = () => derivePath("{Post.title}.tsx", { title }, options).derivedPath
      expect(derive(), JSON.stringify(options)).toBe(expected)
      expect(derive(), "cached").toBe(expected)
    }
    expect(derivePath("{Post.title}.tsx", { title: "Don't Panic" }).derivedPath).toBe("don-t-panic")
    // the option is not validated (neither is it in Gatsby): a non-object value is ignored
    expect(derivePath("{Post.title}.tsx", { title: "Don't Panic" }, true as any).derivedPath).toBe(
      "don-t-panic",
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

  // expected values from Gatsby 5.16's gatsbyPath resolver; they equal the paths of the created pages
  it("returns the path of the page created for the node", async () => {
    const always = await resolver("always")
    expect(await always("/blog/{Post.title}")).toBe("/blog/don-t-panic/")
    expect(await always("/{Post.title}/[...sku]")).toBe("/don-t-panic/[...sku]/")
    const never = await resolver("never")
    expect(await never("/blog/{Post.title}")).toBe("/blog/don-t-panic")
    expect(await never("/{Post.title}/[...sku]")).toBe("/don-t-panic/[...sku]")
    const ignore = await resolver("ignore")
    expect(await ignore("/blog/{Post.title}")).toBe("/blog/don-t-panic")
    expect(await ignore("/{Post.title}/[...sku]")).toBe("/don-t-panic/[...sku]")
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
    expect(await always("/blog/{Post.title}", none)).toBe("/blog/don-t-panic/")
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
