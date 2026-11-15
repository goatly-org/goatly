import { describe, expect, it } from "vitest"
import {
  createPath,
  derivePath,
  getMatchPath,
  ignorePath,
  validatePath,
} from "../src/node/internal-plugins/page-creator"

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
})
