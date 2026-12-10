import { graphql } from "gatsby"

export default function Index({ data }) {
  return (
    <ul>
      {data.allFile.nodes.map((file) => (
        <li key={file.relativePath}>{file.relativePath}</li>
      ))}
    </ul>
  )
}

export const query = graphql`
  {
    allFile(sort: [{ sourceInstanceName: ASC }, { relativePath: ASC }]) {
      nodes {
        relativePath
        relativeDirectory
        sourceInstanceName
        name
        extension
        prettySize
        publicURL
        internal {
          mediaType
          contentDigest
        }
      }
    }
    allDirectory(sort: [{ sourceInstanceName: ASC }, { relativePath: ASC }]) {
      nodes {
        relativePath
        sourceInstanceName
      }
    }
    allMarkdownRemark(sort: { fields: { slug: ASC } }) {
      nodes {
        html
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
