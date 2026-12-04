import React from "react"
import { Link, graphql } from "gatsby"
import Layout from "../components/layout"

// the newest articles of the author: a filter on the node a reference resolves to
export default function Author({ data }) {
  return (
    <Layout>
      <h1>{data.cmsAuthor.name}</h1>
      <ul>
        {data.allCmsArticle.nodes.map((article) => (
          <li key={article.slug}>
            <Link to={`/articles/${article.slug}/`}>{article.title}</Link> ({article.publishedAt})
            <p>{article.excerpt}</p>
          </li>
        ))}
      </ul>
      <p>{data.allCmsArticle.totalCount} articles</p>
    </Layout>
  )
}

export const Head = ({ data }) => <title>{data.cmsAuthor.name}</title>

export const query = graphql`
  query BenchAuthor($id: String!, $slug: String!) {
    cmsAuthor(id: { eq: $id }) {
      name
      bio
      avatar {
        url
      }
    }
    allCmsArticle(
      filter: { author: { slug: { eq: $slug } } }
      sort: { publishedAt: DESC }
      limit: 50
    ) {
      totalCount
      nodes {
        slug
        title
        excerpt
        publishedAt(formatString: "MMMM DD, YYYY")
      }
    }
  }
`
