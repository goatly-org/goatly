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
        {data.allPost.nodes.map((node) => (
          <li key={node.slug}>
            <Link to={`/posts/${node.slug}/`}>{node.title}</Link>
            {node.author && (
              <>
                {" by "}
                <Link to={`/authors/${node.author.slug}/`}>{node.author.name}</Link>
              </>
            )}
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
    allPost(sort: { date: DESC }, limit: $limit, skip: $skip) {
      nodes {
        excerpt
        slug
        title
        author {
          name
          slug
        }
      }
    }
  }
`
