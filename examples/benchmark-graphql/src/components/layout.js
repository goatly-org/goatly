import React from "react"
import { Link, graphql, useStaticQuery } from "gatsby"

export default function Layout({ children }) {
  const data = useStaticQuery(graphql`
    query BenchGraphqlLayout {
      site {
        siteMetadata {
          title
        }
      }
    }
  `)
  return (
    <div style={{ maxWidth: 720, margin: "0 auto", fontFamily: "system-ui" }}>
      <header>
        <Link to="/">{data.site.siteMetadata.title}</Link>
      </header>
      <main>{children}</main>
    </div>
  )
}
