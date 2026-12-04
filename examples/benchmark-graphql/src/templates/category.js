import React from "react"
import { Link, graphql } from "gatsby"
import Layout from "../components/layout"

// the newest articles of the category: a filter on the nodes a reference resolves to
export default function Category({ data }) {
  return (
    <Layout>
      <h1>{data.cmsCategory.name}</h1>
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

export const Head = ({ data }) => <title>{data.cmsCategory.name}</title>

export const query = graphql`
  query BenchCategory($id: String!, $slug: String!) {
    cmsCategory(id: { eq: $id }) {
      name
      description
    }
    allCmsArticle(
      filter: { categories: { elemMatch: { slug: { eq: $slug } } } }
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
