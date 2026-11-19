import { describe, expect, it } from "vitest"
import { extractFromSource } from "../src/node/query/extract"
import {
  transformCommonJsApiFile,
  transformGraphQLTags,
  transformHtmlBodyJsx,
} from "../src/node/vite/transforms"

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
  it("keeps <html>/<body> inside react-helmet's <Helmet>, which reads them as props", () => {
    const code = `import { Helmet } from "react-helmet"
export const Seo = ({ lang }) => <Helmet><html lang={lang} /><body className="b" /><title>t</title></Helmet>
export const Head = () => <><html lang="en" /><Seo lang="de" /></>`
    const out = transformHtmlBodyJsx(code, "/a.jsx", "/rt/head-tags.js")!
    expect(out.code).toContain(
      `<Helmet><html lang={lang} /><body className="b" /><title>t</title></Helmet>`,
    )
    expect(out.code).toContain(`<><__LgHtmlAttributes lang="en" /><Seo lang="de" /></>`)
    expect(
      transformHtmlBodyJsx(code.split("\n").slice(0, 2).join("\n"), "/a.jsx", "/rt/h.js"),
    ).toBeNull()
  })
  it("converts CommonJS modules to ESM with named exports for the names found statically", () => {
    const convert = (code: string) => transformCommonJsApiFile(code, "/x/node_modules/p/helpers.js")
    const listed = convert(
      `function localizedPath() { return "/de/" }\nconst lang = "de"\nmodule.exports = { localizedPath, lang, "not-an-identifier": 1 }`,
    )
    expect(listed).toContain("export default module.exports;")
    expect(listed).toContain(`const __lg_export_0 = module.exports["localizedPath"];`)
    expect(listed).toContain(`const __lg_export_1 = module.exports["lang"];`)
    expect(listed).toContain("export { __lg_export_0 as localizedPath, __lg_export_1 as lang };")
    const assigned = convert(
      `"use strict"\nexports.__esModule = true\nexports.onRouteUpdate = exports.a = void 0\nexports.onRouteUpdate = () => "ok"\nexports.default = 1`,
    )
    expect(assigned).toContain("export { __lg_export_0 as onRouteUpdate, __lg_export_1 as a };")
    expect(assigned.match(/export default/g)).toHaveLength(1)
    expect(transformCommonJsApiFile(`module.exports = function () {}`)).not.toContain("export {")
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
