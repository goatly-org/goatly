import { describe, expect, it, vi } from "vitest"
import { MdxCompiler, type CompilerHelpers } from "../src/compile"
import { splitFrontmatter } from "../src/frontmatter"
import { onPreBootstrap } from "../src/gatsby-node"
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

  it("reads frontmatter without a closing fence to the end of the file, as gray-matter does", () => {
    const { data, body, source } = splitFrontmatter("---\ntitle: A\ncategories:\n\n- Tech\n")
    expect(data).toEqual({ title: "A", categories: ["Tech"] })
    expect(body).toBe("")
    expect(source).toBe("\n\n\n\n\n")
    expect(splitFrontmatter("﻿---\r\ntitle: A").data).toEqual({ title: "A" })
    expect(splitFrontmatter("---\n")).toEqual({ data: {}, body: "", source: "\n" })
  })

  it("reads the opening fence with spaces and a language, in linear time", () => {
    for (const fence of ["---", "--- \t", "---yaml", "--- yaml \t"])
      expect(splitFrontmatter(`${fence}\ntitle: A\n---\n`).data).toEqual({ title: "A" })
    const start = performance.now()
    const file = `---${" ".repeat(200_000)}x`
    expect(splitFrontmatter(file).body).toBe(file)
    expect(performance.now() - start).toBeLessThan(1000)
  })

  it("loads YAML with the schema of gray-matter's js-yaml 3: dates, merge keys, YAML 1.1 tags", () => {
    const yaml = [
      "date: 2026-01-02T10:20:30Z",
      "draft: yes",
      "n: 012",
      "base: &b {x: 1}",
      "derived: {<<: *b, y: 2}",
      "bin: !!binary aGk=",
      "o: !!omap [a: 1, b: 2]",
      "p: !!pairs [a: 1]",
      "s: !!set {a, b}",
      "? [c, d]",
      ": 3",
    ].join("\n")
    expect(splitFrontmatter(`---\n${yaml}\n---\n`).data).toEqual({
      date: new Date("2026-01-02T10:20:30Z"),
      draft: "yes",
      n: 12,
      base: { x: 1 },
      derived: { x: 1, y: 2 },
      bin: new Uint8Array([104, 105]),
      o: [{ a: 1 }, { b: 2 }],
      p: [["a", 1]],
      s: { a: null, b: null },
      "c,d": 3,
    })
  })

  it("reads multi-line values without indentation, as gray-matter does", () => {
    const yaml = [
      'description: "Curious people, a',
      "regular \\",
      "publication",
      "",
      'with: news"',
      "quote: 'it''s",
      "one'",
      "tags: [",
      "a,",
      '"b',
      'c"',
      "]",
      "nested:",
      "  - - { x: 1,",
      "y: 2",
      "}",
      "last: |",
      '  "kept',
      "  as is",
    ]
    const data = {
      description: "Curious people, a regular publication\nwith: news",
      quote: "it's one",
      tags: ["a", "b c"],
      nested: [[{ x: 1, y: 2 }]],
      last: '"kept\nas is\n',
    }
    for (const eol of ["\n", "\r\n"])
      expect(splitFrontmatter(["---", ...yaml, "---", ""].join(eol)).data).toEqual(data)
  })

  it("rejects a quoted value or a list that is not closed", () => {
    expect(() => splitFrontmatter('---\na: "b\nc: d\n---\n')).toThrow(/double quoted scalar/)
    expect(() => splitFrontmatter("---\na: [b,\nc: d\n---\n")).toThrow(/flow collection/)
  })

  it("closes frontmatter only at a line that is the fence", () => {
    const { data, body } = splitFrontmatter("---\ntitle: Wait...\nlead: a ---\n---\n# Hi\n")
    expect(data).toEqual({ title: "Wait...", lead: "a ---" })
    expect(body).toBe("# Hi\n")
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

  it("compiles .md files as MDX by default, as gatsby-plugin-mdx 5 does", async () => {
    const { code } = await new MdxCompiler(options, helpers()).compile(
      "/d.md",
      '<Callout title="t">In a .md file</Callout>\n\n{1 + 1}',
    )
    expect(code).toContain("_jsx(Callout, {")
    expect(code).toContain("1 + 1]")
    expect(code).not.toContain("__html")
  })

  it('compiles .md files as Markdown with mdFormat: "md", and reports MDX errors with their line', async () => {
    const compiler = new MdxCompiler({ ...options, mdFormat: "md" }, helpers())
    const md = await compiler.compile("/c.md", "---\ntitle: C\n---\na < b {c}")
    expect(md.code).toContain('"a < b {c}"')
    await expect(compiler.compile("/c.mdx", "---\ntitle: C\n---\n\na <b")).rejects.toMatchObject({
      place: { line: 5 },
    })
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
