import { useContext } from "react"
import { graphql, useStaticQuery } from "gatsby"
import { RootContext } from "../wrappers"

export function Seo({ title, description }: { title: string; description?: string }) {
  const data = useStaticQuery(graphql`
    query SeoMeta {
      site {
        siteMetadata {
          title
        }
      }
    }
  `)
  return (
    <>
      {/* one string child: React 19 renders <title>{a} | {b}</title> as an empty title */}
      <title>{`${title} | ${data.site.siteMetadata.title}`}</title>
      {description && <meta name="description" content={description} />}
      {/* wrapRootElement's context reaches the Head */}
      <meta name="root-ctx" content={useContext(RootContext)} />
    </>
  )
}
