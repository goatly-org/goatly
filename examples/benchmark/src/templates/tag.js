import React from "react"
import { Link, graphql } from "gatsby"
import Layout from "../components/layout"

export default function Tag({ data, pageContext }) {
  return (
    <Layout>
      <h1>
        #{pageContext.tag} ({data.allMarkdownRemark.totalCount} posts)
      </h1>
      <ul>
        {data.allMarkdownRemark.nodes.map((node) => (
          <li key={node.fields.slug}>
            <Link to={node.fields.slug}>{node.frontmatter.title}</Link>
          </li>
        ))}
      </ul>
    </Layout>
  )
}

export const Head = ({ pageContext }) => <title>{`#${pageContext.tag}`}</title>

export const query = graphql`
  query BenchTag($tag: String!) {
    allMarkdownRemark(
      filter: { frontmatter: { tags: { in: [$tag] } } }
      sort: { frontmatter: { date: DESC } }
      limit: 50
    ) {
      totalCount
      nodes {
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
