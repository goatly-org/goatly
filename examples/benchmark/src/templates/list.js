import React from "react"
import { Link, graphql } from "gatsby"
import Layout from "../components/layout"

export default function List({ data, pageContext }) {
  const { currentPage, numPages } = pageContext
  return (
    <Layout>
      <h1>
        Posts – page {currentPage} of {numPages}
      </h1>
      <ul>
        {data.allMarkdownRemark.nodes.map((node) => (
          <li key={node.fields.slug}>
            <Link to={node.fields.slug}>{node.frontmatter.title}</Link>
            <p>{node.excerpt}</p>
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

export const Head = ({ pageContext }) => <title>{`Posts – page ${pageContext.currentPage}`}</title>

export const query = graphql`
  query BenchList($skip: Int!, $limit: Int!) {
    allMarkdownRemark(sort: { frontmatter: { date: DESC } }, limit: $limit, skip: $skip) {
      nodes {
        excerpt(pruneLength: 140)
        fields {
          slug
        }
        frontmatter {
          title
        }
      }
    }
  }
`
