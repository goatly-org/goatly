import { createRequire } from "node:module"
import { describe, expect, it } from "vitest"
import { createNodeId, uuidv5 } from "../src/node/utils/create-node-id"
import { createContentDigest } from "../src/node/utils/content-digest"
import { murmurhash } from "../src/node/utils/murmurhash"
import {
  applyTrailingSlashOption,
  generateComponentChunkName,
  generateHtmlPath,
} from "../src/node/utils/paths"
import { camelCase } from "../src/node/schema/naming"

// real Gatsby packages installed for the example sites
const require = createRequire(
  new URL(
    "../../../examples/blog/node_modules/gatsby-source-filesystem/package.json",
    import.meta.url,
  ),
)
const coreUtils = require("gatsby-core-utils")

describe("Gatsby compatible utilities", () => {
  it("createContentDigest matches gatsby-core-utils", () => {
    for (const input of ["hello", { b: 2, a: [1, { z: 1, y: 2 }] }, Buffer.from("buffer")]) {
      expect(createContentDigest(input)).toBe(coreUtils.createContentDigest(input))
    }
  })

  it("murmurhash matches gatsby-core-utils (static query hashes)", () => {
    const text = "query { site { siteMetadata { title } } }"
    expect(murmurhash(text, 0)).toBe(coreUtils.murmurhash(text, 0))
  })

  it("uuidv5 matches RFC 4122 test vectors", () => {
    // uuid package test vector: v5("hello.example.com", DNS namespace)
    expect(uuidv5("hello.example.com", "6ba7b810-9dad-11d1-80b4-00c04fd430c8")).toBe(
      "fdda765f-fc57-5604-a269-52a7df8164ec",
    )
  })

  it("createNodeId is deterministic and namespaced", () => {
    expect(createNodeId("foo", "plugin-a")).toBe(createNodeId("foo", "plugin-a"))
    expect(createNodeId("foo", "plugin-a")).not.toBe(createNodeId("foo", "plugin-b"))
    expect(createNodeId(42)).toMatch(/^[0-9a-f-]{36}$/)
  })

  it("applies the trailingSlash option like Gatsby", () => {
    expect(applyTrailingSlashOption("/blog", "always")).toBe("/blog/")
    expect(applyTrailingSlashOption("/blog/", "never")).toBe("/blog")
    expect(applyTrailingSlashOption("/", "never")).toBe("/")
    expect(applyTrailingSlashOption("/404.html", "always")).toBe("/404.html")
    expect(applyTrailingSlashOption("/blog", "ignore")).toBe("/blog")
  })

  it("generates paths and chunk names", () => {
    expect(generateHtmlPath("/public", "/blog/post/")).toBe("/public/blog/post/index.html")
    expect(generateHtmlPath("/public", "/404.html")).toBe("/public/404.html")
    expect(generateComponentChunkName("/site/src/pages/index.tsx", "/site")).toBe(
      "component---src-pages-index-tsx",
    )
  })

  it("camelCase follows lodash for root query field names", () => {
    expect(camelCase("all MarkdownRemark")).toBe("allMarkdownRemark")
    expect(camelCase("SitePage")).toBe("sitePage")
    expect(camelCase("all HTMLPage")).toBe("allHtmlPage")
    expect(camelCase("child ImageSharp")).toBe("childImageSharp")
  })
})
