import React from "react"
import { Link, graphql } from "gatsby"
import Layout from "../components/layout"

export default function Post({ data }) {
  const post = data.post
  return (
    <Layout>
      <article>
        <h1>{post.title}</h1>
        <p>
          {post.date} · {post.readingTime} min read
        </p>
        <div dangerouslySetInnerHTML={{ __html: post.body }} />
        <p>
          {post.tags.map((t) => (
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
    <title>{data.post.title}</title>
    <meta name="description" content={data.post.description} />
  </>
)

export const query = graphql`
  query BenchPost($id: String!) {
    post(id: { eq: $id }) {
      body
      readingTime
      title
      description
      date(formatString: "MMMM DD, YYYY")
      tags
    }
  }
`
