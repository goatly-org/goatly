import * as React from "react"
import { graphql, Link, type PageProps } from "gatsby"

type Data = {
  allMdx: {
    nodes: { id: string; excerpt: string; frontmatter: { title: string; slug: string } }[]
  }
}

export default function Index({ data }: PageProps<Data>) {
  return (
    <ul>
      {data.allMdx.nodes.map((post) => (
        <li key={post.id}>
          <Link to={`/posts/${post.frontmatter.slug}/`}>{post.frontmatter.title}</Link>
          <p className="excerpt">{post.excerpt}</p>
        </li>
      ))}
    </ul>
  )
}

export const query = graphql`
  {
    allMdx(filter: { frontmatter: { slug: { ne: null } } }, sort: { frontmatter: { date: ASC } }) {
      nodes {
        id
        excerpt(pruneLength: 40)
        frontmatter {
          title
          slug
        }
      }
    }
  }
`
