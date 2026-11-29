import { graphql } from "@goatly/astro/data"

// an Astro endpoint that reads the Gatsby data layer
export async function GET() {
  const data = await graphql<{
    allMarkdownRemark: {
      nodes: Array<{ fields: { slug: string }; frontmatter: { title: string } }>
    }
  }>(
    `
      query ($limit: Int!) {
        allMarkdownRemark(sort: { frontmatter: { date: ASC } }, limit: $limit) {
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
    `,
    { limit: 2 },
  )
  return Response.json(data.allMarkdownRemark.nodes)
}
