import React from "react"
import { Link, graphql } from "gatsby"
import Layout from "../components/layout"

// the newest articles of the tag: a filter on the nodes a reference resolves to
export default function Tag({ data }) {
  return (
    <Layout>
      <h1>{data.cmsTag.name}</h1>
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

export const Head = ({ data }) => <title>{data.cmsTag.name}</title>

export const query = graphql`
  query BenchTag($id: String!, $slug: String!) {
    cmsTag(id: { eq: $id }) {
      name
    }
    allCmsArticle(
      filter: { tags: { elemMatch: { slug: { eq: $slug } } } }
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
