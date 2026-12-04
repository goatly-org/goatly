import React from "react"
import { Link, graphql } from "gatsby"
import Layout from "../components/layout"

export default function List({ data, pageContext }) {
  const { currentPage, numPages } = pageContext
  return (
    <Layout>
      <h1>
        Articles – page {currentPage} of {numPages}
      </h1>
      <ul>
        {data.allCmsArticle.nodes.map((article) => (
          <li key={article.slug}>
            <Link to={`/articles/${article.slug}/`}>{article.title}</Link>
            {" by "}
            <Link to={`/authors/${article.author.slug}/`}>{article.author.name}</Link>
            <p>{article.excerpt}</p>
          </li>
        ))}
      </ul>
      <nav>
        {currentPage > 1 && (
          <Link to={currentPage === 2 ? "/" : `/page/${currentPage - 1}/`}>← Newer</Link>
        )}{" "}
        {currentPage < numPages && <Link to={`/page/${currentPage + 1}/`}>Older →</Link>}
      </nav>
    </Layout>
  )
}

export const Head = ({ pageContext }) => (
  <title>{`Articles – page ${pageContext.currentPage}`}</title>
)

export const query = graphql`
  query BenchArticleList($skip: Int!, $limit: Int!) {
    allCmsArticle(sort: { publishedAt: DESC }, limit: $limit, skip: $skip) {
      nodes {
        slug
        title
        excerpt
        author {
          name
          slug
        }
        hero {
          url
          alt
        }
      }
    }
  }
`
