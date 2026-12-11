import * as React from "react"
import { graphql, Link } from "gatsby"
import { GatsbyImage } from "gatsby-plugin-image"
import { renderRichText } from "gatsby-source-contentful/rich-text"

export default function BlogPost({ data, pageContext }) {
  const post = data.contentfulBlogPost
  return (
    <article>
      <h1>{post.title}</h1>
      <GatsbyImage image={post.heroImage.gatsbyImageData} alt={post.heroImage.title} />
      <div className="body">{renderRichText(post.body)}</div>
      {pageContext.next && (
        <Link id="next" to={`/blog/${pageContext.next}/`}>
          Next
        </Link>
      )}
    </article>
  )
}

export function Head({ data }) {
  const post = data.contentfulBlogPost
  return (
    <>
      <title>{post.title}</title>
      <meta property="og:image" content={post.heroImage.resize.src} />
    </>
  )
}

export const query = graphql`
  query BlogPostBySlug($slug: String!) {
    contentfulBlogPost(slug: { eq: $slug }) {
      title
      body {
        raw
      }
      heroImage {
        title
        gatsbyImageData(layout: FULL_WIDTH, placeholder: DOMINANT_COLOR)
        resize(height: 630, width: 1200) {
          src
        }
      }
    }
  }
`
