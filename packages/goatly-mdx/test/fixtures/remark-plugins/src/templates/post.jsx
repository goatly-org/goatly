import * as React from "react"
import { graphql } from "gatsby"

export default function Post({ data, children }) {
  return (
    <main>
      <h1>{data.mdx.frontmatter.title}</h1>
      <ol className="headings">
        {data.mdx.headings.map((h) => (
          <li key={h.id}>{h.id}</li>
        ))}
      </ol>
      <article>{children}</article>
    </main>
  )
}

export const query = graphql`
  query ($id: String!) {
    mdx(id: { eq: $id }) {
      frontmatter {
        title
      }
      headings {
        id
      }
    }
  }
`
