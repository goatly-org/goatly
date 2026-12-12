import * as React from "react"
import { graphql } from "gatsby"
import { GatsbyImage } from "@goatly/image"

export default function Index({ data }) {
  return (
    <main>
      {data.allContentfulBlogPost.nodes.map((post) => (
        <article key={post.slug}>
          <h2>{post.title}</h2>
          <GatsbyImage image={post.heroImage.gatsbyImageData} alt={post.heroImage.title} />
        </article>
      ))}
    </main>
  )
}

export function Head({ data }) {
  return (
    <meta property="og:image" content={data.allContentfulBlogPost.nodes[0].heroImage.resize.src} />
  )
}

export const query = graphql`
  {
    allContentfulBlogPost(sort: { publishDate: DESC }) {
      nodes {
        title
        slug
        heroImage {
          title
          gatsbyImageData(layout: CONSTRAINED, width: 40, placeholder: DOMINANT_COLOR)
          resize(height: 630, width: 1200) {
            src
          }
        }
      }
    }
  }
`
