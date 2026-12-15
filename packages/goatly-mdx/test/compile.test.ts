import { describe, expect, it, vi } from "vitest"
import { MdxCompiler, type CompilerHelpers } from "../src/compile"
import { splitFrontmatter } from "../src/frontmatter"
import { onPreBootstrap, shouldOnCreateNode } from "../src/gatsby-node"
import { excerptText, tableOfContents } from "../src/metadata"
import { normalizeOptions } from "../src/options"

function helpers(cache = new Map<string, unknown>()): CompilerHelpers {
  return {
    getNode: () => undefined,
    getNodesByType: () => [],
    pathPrefix: "",
    reporter: {},
    cache: {
      get: async (key) => structuredClone(cache.get(key)),
      set: async (key, value) => cache.set(key, structuredClone(value)),
    },
    store: { getState: () => ({ config: {} }) },
  }
}

describe("splitFrontmatter", () => {
  it("parses YAML frontmatter and keeps the content's line numbers", () => {
    const { data, body, source } = splitFrontmatter(
      "---\ntitle: A\ndate: 2026-01-02\n---\n\n# Hi\n",
    )
    expect(data).toEqual({ title: "A", date: new Date("2026-01-02") })
    expect(body).toBe("\n# Hi\n")
    expect(source).toBe("\n\n\n\n\n# Hi\n")
  })

  it("gives an empty object without frontmatter, or with frontmatter that isn't an object", () => {
    expect(splitFrontmatter("# Hi").data).toEqual({})
    expect(splitFrontmatter("---\n---\n# Hi").data).toEqual({})
    expect(splitFrontmatter("---\n- a\n---\n# Hi").data).toEqual({})
  })
})

describe("MdxCompiler", () => {
  const options = normalizeOptions({ extensions: [".mdx", ".md"] })

  it("compiles a file once: the next compile with the same contents comes from the cache", async () => {
    const cache = new Map<string, unknown>()
    const remark = vi.fn()
    const opts = { ...options, mdxOptions: { remarkPlugins: [() => remark] } }
    const a = await new MdxCompiler(opts, helpers(cache)).compile("/a.mdx", "# One\n\nText")
    // (another process: a compiler of its own, with the same cache)
    const b = await new MdxCompiler(opts, helpers(cache)).compile("/a.mdx", "# One\n\nText")
    expect(remark).toHaveBeenCalledTimes(1)
    expect(b).toEqual(a)
    await new MdxCompiler(opts, helpers(cache)).compile("/a.mdx", "# Two\n\nText")
    expect(remark).toHaveBeenCalledTimes(2)
  })

  it("keeps what excerpt and tableOfContents need, for any pruneLength and maxDepth", async () => {
    const source = [
      "# Title",
      "",
      "Some text that is long enough to be cut at a few places.",
      "",
      "## Two",
      "",
      "### Three",
      "",
      "## Again",
    ].join("\n")
    const { meta } = await new MdxCompiler(options, helpers()).compile("/b.mdx", source)
    // (rehype-infer-description-meta's whitespace, which gatsby-plugin-mdx 5 gives too: only the
    // first line break becomes a space)
    expect(excerptText(meta, 140)).toBe(
      "Some text that is long enough to be cut at a few places. Two\nThree\nAgain",
    )
    expect(excerptText(meta, 20)).toBe("Some text that is…")
    expect(tableOfContents(meta, 6)).toEqual({
      items: [
        {
          url: "#title",
          title: "Title",
          items: [
            { url: "#two", title: "Two", items: [{ url: "#three", title: "Three" }] },
            { url: "#again", title: "Again" },
          ],
        },
      ],
    })
    expect(tableOfContents(meta, 2)).toEqual({
      items: [
        {
          url: "#title",
          title: "Title",
          items: [
            { url: "#two", title: "Two" },
            { url: "#again", title: "Again" },
          ],
        },
      ],
    })
    expect(meta.headings.map((h) => `${h.depth}:${h.value}`)).toEqual([
      "1:Title",
      "2:Two",
      "3:Three",
      "2:Again",
    ])
    expect(meta.words).toBe(17)
  })

  it("compiles .md files as Markdown, and reports MDX errors with their line", async () => {
    const compiler = new MdxCompiler(options, helpers())
    const md = await compiler.compile("/c.md", "---\ntitle: C\n---\na < b {c}")
    expect(md.code).toContain('"a < b {c}"')
    await expect(compiler.compile("/c.mdx", "---\ntitle: C\n---\n\na <b")).rejects.toMatchObject({
      place: { line: 5 },
    })
  })

  it("compiles each .md file in the format that an mdFormat function gives for its path", async () => {
    const mdFormat = (file: string) => (file.startsWith("/mdx/") ? "mdx" : "md")
    const compiler = new MdxCompiler({ ...options, mdFormat }, helpers())
    expect((await compiler.compile("/md/c.md", "a < b {c}")).code).toContain('"a < b {c}"')
    await expect(compiler.compile("/mdx/c.md", "a <b")).rejects.toMatchObject({
      place: { line: 1 },
    })
    // (always MDX for .mdx files)
    await expect(compiler.compile("/md/c.mdx", "a <b")).rejects.toThrow()
  })
})

describe("shouldOnCreateNode", () => {
  const file = (relativePath: string) => ({
    internal: { type: "File" },
    ext: relativePath.slice(relativePath.lastIndexOf(".")),
    relativePath,
  })

  it("gives no Mdx node to the File nodes that shouldBlockNodeFromTransformation blocks", () => {
    const pluginOptions = {
      extensions: [".mdx", ".md"],
      shouldBlockNodeFromTransformation: (node: any) => node.relativePath.startsWith("raw/"),
    }
    expect(shouldOnCreateNode({ node: file("docs/a.md") }, pluginOptions)).toBe(true)
    expect(shouldOnCreateNode({ node: file("raw/a.md") }, pluginOptions)).toBe(false)
    expect(shouldOnCreateNode({ node: file("docs/a.txt") }, pluginOptions)).toBe(false)
  })
})

describe("onPreBootstrap", () => {
  const run = (extensions: string[], plugins: string[]) => {
    const warn = vi.fn()
    onPreBootstrap(
      {
        store: { getState: () => ({ flattenedPlugins: plugins.map((name) => ({ name })) }) },
        reporter: { warn },
      } as any,
      { extensions },
    )
    return warn
  }

  it("warns when .md files are compiled and gatsby-transformer-remark is a plugin too", () => {
    const warn = run([".mdx", ".md"], ["gatsby-plugin-mdx", "gatsby-transformer-remark"])
    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0]![0]).toContain("both a MarkdownRemark and an Mdx node")
    expect(run([".mdx"], ["gatsby-plugin-mdx", "gatsby-transformer-remark"])).not.toBeCalled()
    expect(run([".mdx", ".md"], ["gatsby-plugin-mdx"])).not.toBeCalled()
  })
})
