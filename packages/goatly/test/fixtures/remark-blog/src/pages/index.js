import * as React from "react"
import { Link, graphql } from "gatsby"

import Bio from "../components/bio"
import Seo from "../components/seo"

const BlogIndex = ({ data }) => {
  const posts = data.allMarkdownRemark.nodes

  return (
    <main>
      <Bio />
      <ol style={{ listStyle: `none` }}>
        {posts.map((post) => (
          <li key={post.fields.slug}>
            <article className="post-list-item">
              <h2>
                <Link to={post.fields.slug}>{post.frontmatter.title || post.fields.slug}</Link>
              </h2>
              <small>{post.frontmatter.date}</small>
              <p
                dangerouslySetInnerHTML={{ __html: post.frontmatter.description || post.excerpt }}
              />
            </article>
          </li>
        ))}
      </ol>
    </main>
  )
}

export default BlogIndex

export const Head = () => <Seo title="All posts" />

export const pageQuery = graphql`
  {
    allMarkdownRemark(sort: { frontmatter: { date: DESC } }) {
      nodes {
        excerpt
        fields {
          slug
        }
        frontmatter {
          date(formatString: "MMMM DD, YYYY")
          title
          description
        }
      }
    }
  }
`
