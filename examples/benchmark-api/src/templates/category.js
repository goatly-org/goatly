import React from "react"
import { Link, graphql } from "gatsby"
import Layout from "../components/layout"

// (large profile)
export default function Category({ data }) {
  const { category, allPost } = data
  return (
    <Layout>
      <h1>
        {category.name} ({allPost.totalCount} posts)
      </h1>
      <p>{category.description}</p>
      <ul>
        {allPost.nodes.map((node) => (
          <li key={node.slug}>
            <Link to={`/posts/${node.slug}/`}>{node.title}</Link>
            {node.author && ` by ${node.author.name}`}
          </li>
        ))}
      </ul>
    </Layout>
  )
}

export const Head = ({ data }) => <title>{data.category.name}</title>

export const query = graphql`
  query BenchCategory($id: String!) {
    category(id: { eq: $id }) {
      name
      description
    }
    allPost(
      filter: { categories: { elemMatch: { id: { eq: $id } } } }
      sort: { date: DESC }
      limit: 50
    ) {
      totalCount
      nodes {
        slug
        title
        author {
          name
        }
      }
    }
  }
`
