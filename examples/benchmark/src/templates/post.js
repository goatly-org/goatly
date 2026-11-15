import React from "react"
import { Link, graphql } from "gatsby"
import Layout from "../components/layout"

export default function Post({ data }) {
  const post = data.markdownRemark
  return (
    <Layout>
      <article>
        <h1>{post.frontmatter.title}</h1>
        <p>
          {post.frontmatter.date} · {post.timeToRead} min read
        </p>
        <div dangerouslySetInnerHTML={{ __html: post.html }} />
        <p>
          {post.frontmatter.tags.map((t) => (
            <Link key={t} to={`/tags/${t}/`} style={{ marginRight: 8 }}>
              #{t}
            </Link>
          ))}
        </p>
      </article>
    </Layout>
  )
}

export const Head = ({ data }) => (
  <>
    <title>{data.markdownRemark.frontmatter.title}</title>
    <meta name="description" content={data.markdownRemark.frontmatter.description} />
  </>
)

export const query = graphql`
  query BenchPost($id: String!) {
    markdownRemark(id: { eq: $id }) {
      html
      timeToRead
      frontmatter {
        title
        description
        date(formatString: "MMMM DD, YYYY")
        tags
      }
    }
  }
`
