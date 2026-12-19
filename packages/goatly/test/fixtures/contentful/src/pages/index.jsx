import * as React from "react"
import { graphql, Link } from "gatsby"
import { GatsbyImage } from "gatsby-plugin-image"

export default function Index({ data }) {
  return (
    <main>
      <h1>{data.site.siteMetadata.title}</h1>
      <ul>
        {data.allContentfulBlogPost.nodes.map((post) => (
          <li key={post.slug} className="post">
            <GatsbyImage image={post.heroImage.gatsbyImageData} alt={post.heroImage.title} />
            <Link to={`/blog/${post.slug}/`}>{post.title}</Link>
            <p>{post.description.description}</p>
            <time>{post.publishDate}</time>
          </li>
        ))}
      </ul>
    </main>
  )
}

export const query = graphql`
  {
    site {
      siteMetadata {
        title
      }
    }
    allContentfulBlogPost(sort: { publishDate: DESC }) {
      nodes {
        title
        slug
        publishDate(formatString: "MMMM Do, YYYY")
        description {
          description
        }
        heroImage {
          title
          gatsbyImageData(layout: CONSTRAINED, width: 40, placeholder: NONE)
        }
      }
    }
  }
`
