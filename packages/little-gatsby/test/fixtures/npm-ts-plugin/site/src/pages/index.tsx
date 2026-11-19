import { graphql, type PageProps } from "gatsby"

export default function Index({
  data,
}: PageProps<{ site: { siteMetadata: { tsPlugin: string } } }>) {
  return (
    <main>
      <h1>Index</h1>
      <p id="site-metadata">{data.site.siteMetadata.tsPlugin}</p>
    </main>
  )
}

export const query = graphql`
  {
    site {
      siteMetadata {
        tsPlugin
      }
    }
  }
`
