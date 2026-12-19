import * as React from "react"
import { graphql } from "gatsby"

export default function Index({ data }) {
  const post = data.markdownRemark
  return (
    <article>
      <h1>{post.frontmatter.title}</h1>
      <div className="body" dangerouslySetInnerHTML={{ __html: post.html }} />
    </article>
  )
}

export const query = graphql`
  {
    markdownRemark {
      frontmatter {
        title
      }
      html
    }
  }
`
