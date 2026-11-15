import { describe, expect, it } from "vitest"
import { extractFromSource } from "../src/node/query/extract"
import { transformGraphQLTags, transformHtmlBodyJsx } from "../src/node/vite/transforms"

const source = `
import { graphql, useStaticQuery, StaticQuery } from "gatsby"
const sq = graphql\`query Named { site { id } }\`
export default function Page() {
  const a = useStaticQuery(graphql\`{ site { siteMetadata { title } } }\`)
  const b = useStaticQuery(sq)
  return <StaticQuery query={graphql\`{ allFile { totalCount } }\`} render={(d) => d} />
}
export const query = graphql\`query PageQuery($id: String!) { markdownRemark(id: { eq: $id }) { ...Frag } }\`
export const fragment = graphql\`fragment Frag on MarkdownRemark { html }\`
`

describe("query extraction", () => {
  it("classifies static queries, page queries and fragments", () => {
    const { tags, error } = extractFromSource("/site/src/pages/x.tsx", source)
    expect(error).toBeUndefined()
    expect(tags.map((t) => t.kind)).toEqual(["static", "static", "static", "page", "fragment"])
    expect(tags[3]!.exportName).toBe("query")
  })
  it("ignores graphql tags imported from other libraries", () => {
    const code = `import { graphql } from "react-relay"\nconst q = graphql\`query { a }\``
    expect(extractFromSource("/a.ts", code).tags).toEqual([])
  })
  it("rewrites static queries to data module imports and removes page queries", () => {
    const out = transformGraphQLTags(source, "/site/src/pages/x.tsx", {
      virtualPrefix: "virtual:sq/",
    })!
    expect(out.code).toMatch(/import __lg_sq_\d+ from "virtual:sq\/\d+"/)
    expect(out.code).not.toContain("graphql`")
    expect(out.code).toMatch(/export const query = "\d+"/)
  })
  it("rewrites <html>/<body> in Head exports", () => {
    const out = transformHtmlBodyJsx(
      `export const Head = () => <><html lang="en" /><body className="x"></body><title>t</title></>`,
      "/a.tsx",
      "/rt/head-tags.js",
    )!
    expect(out.code).toContain(`<__LgHtmlAttributes lang="en" />`)
    expect(out.code).toContain(`<__LgBodyAttributes className="x"></__LgBodyAttributes>`)
    expect(out.code).toContain(`from "/rt/head-tags.js"`)
  })
})
