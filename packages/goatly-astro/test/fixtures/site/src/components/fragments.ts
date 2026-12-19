import { graphql } from "gatsby"

export const siteTitle = graphql`
  fragment SiteTitle on Site {
    siteMetadata {
      title
    }
  }
`
