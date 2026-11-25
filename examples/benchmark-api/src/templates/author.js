import React from "react"
import { Link, graphql } from "gatsby"
import Layout from "../components/layout"

// (large profile)
export default function Author({ data }) {
  const { author, allPost } = data
  return (
    <Layout>
      <h1>
        <img src={author.avatar.url} alt="" width={96} height={96} /> {author.name} (
        {allPost.totalCount} posts)
      </h1>
      <p>{author.bio}</p>
      <ul>
        {allPost.nodes.map((node) => (
          <li key={node.slug}>
            <Link to={`/posts/${node.slug}/`}>{node.title}</Link> ({node.date})<p>{node.excerpt}</p>
          </li>
        ))}
      </ul>
    </Layout>
  )
}

export const Head = ({ data }) => <title>{data.author.name}</title>

export const query = graphql`
  query BenchAuthor($id: String!) {
    author(id: { eq: $id }) {
      name
      bio
      avatar {
        url
      }
    }
    allPost(filter: { author: { id: { eq: $id } } }, sort: { date: DESC }, limit: 50) {
      totalCount
      nodes {
        slug
        title
        excerpt
        date(formatString: "MMMM DD, YYYY")
      }
    }
  }
`
