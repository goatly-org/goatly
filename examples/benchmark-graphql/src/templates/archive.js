import React from "react"
import { Link, graphql } from "gatsby"
import Layout from "../components/layout"

// (large profile) the articles of a month: a range of dates, oldest first
export default function Archive({ data, pageContext }) {
  const { nodes, totalCount } = data.allCmsArticle
  return (
    <Layout>
      <h1>Archive: {pageContext.month}</h1>
      <p>{totalCount} articles</p>
      <ul>
        {nodes.map((article) => (
          <li key={article.slug}>
            <Link to={`/articles/${article.slug}/`}>{article.title}</Link> ({article.publishedAt},{" "}
            <Link to={`/authors/${article.author.slug}/`}>{article.author.name}</Link>
            {article.categories.map((category) => (
              <React.Fragment key={category.slug}>
                {" · "}
                <Link to={`/categories/${category.slug}/`}>{category.name}</Link>
              </React.Fragment>
            ))}
            )<p>{article.excerpt}</p>
          </li>
        ))}
      </ul>
    </Layout>
  )
}

export const Head = ({ pageContext }) => <title>{`Archive: ${pageContext.month}`}</title>

export const query = graphql`
  query BenchArchive($from: Date!, $to: Date!) {
    allCmsArticle(filter: { publishedAt: { gte: $from, lt: $to } }, sort: { publishedAt: ASC }) {
      totalCount
      nodes {
        slug
        title
        excerpt
        publishedAt(formatString: "MMMM DD, YYYY")
        author {
          name
          slug
        }
        categories {
          name
          slug
        }
      }
    }
  }
`
