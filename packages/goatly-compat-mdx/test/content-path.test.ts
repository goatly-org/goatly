import { describe, expect, it } from "vitest"
import { splitContentFilePath } from "../src/content-path"

describe("splitContentFilePath", () => {
  it("splits a Gatsby 5 MDX page component into the template and the content file", () => {
    expect(
      splitContentFilePath("/site/src/templates/post.tsx?__contentFilePath=/site/content/a.mdx"),
    ).toEqual({ template: "/site/src/templates/post.tsx", content: "/site/content/a.mdx" })
    // Windows paths, as goatly passes them to Vite (with forward slashes)
    expect(splitContentFilePath("C:/site/post.jsx?__contentFilePath=C:/site/a b.mdx")).toEqual({
      template: "C:/site/post.jsx",
      content: "C:/site/a b.mdx",
    })
  })

  it("ignores gatsby-plugin-mdx's export parameter and the dev server's parameters", () => {
    const content = "/site/content/a.mdx"
    for (const suffix of ["&export=head", "&export=default", "&t=1712345678901", "&import&t=1"])
      expect(splitContentFilePath(`/site/post.tsx?__contentFilePath=${content}${suffix}`)).toEqual({
        template: "/site/post.tsx",
        content,
      })
  })

  it("is undefined for other ids", () => {
    expect(splitContentFilePath("/site/src/pages/about.mdx")).toBeUndefined()
    expect(splitContentFilePath("/site/src/post.tsx?raw")).toBeUndefined()
    expect(splitContentFilePath("/site/src/post.tsx?__contentFilePath=")).toBeUndefined()
  })
})
