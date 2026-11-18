import React from "react"
import { Link, graphql } from "gatsby"
import Layout from "../components/layout"

export default function Tag({ data, pageContext }) {
  return (
    <Layout>
      <h1>
        #{pageContext.tag} ({data.allPost.totalCount} posts)
      </h1>
      <ul>
        {data.allPost.nodes.map((node) => (
          <li key={node.slug}>
            <Link to={`/posts/${node.slug}/`}>{node.title}</Link>
          </li>
        ))}
      </ul>
    </Layout>
  )
}

export const Head = ({ pageContext }) => <title>{`#${pageContext.tag}`}</title>

export const query = graphql`
  query BenchTag($tag: String!) {
    allPost(filter: { tags: { in: [$tag] } }, sort: { date: DESC }, limit: 50) {
      totalCount
      nodes {
        slug
        title
      }
    }
  }
`
