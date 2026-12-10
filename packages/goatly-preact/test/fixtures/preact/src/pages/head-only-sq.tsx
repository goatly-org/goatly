import { graphql, Link, useStaticQuery, type HeadFC } from "gatsby"

export default function HeadOnlyStaticQuery() {
  return (
    <main>
      <h1>Static query in Head</h1>
      <Link id="to-home" to="/">
        Home
      </Link>
    </main>
  )
}

/** a static query used only by the Head: its result must be part of the page's static queries */
export const Head: HeadFC = () => {
  const data = useStaticQuery(graphql`
    query HeadOnly {
      site {
        siteMetadata {
          siteUrl
        }
      }
    }
  `)
  return <title>{`SQ ${data.site.siteMetadata.siteUrl}`}</title>
}
