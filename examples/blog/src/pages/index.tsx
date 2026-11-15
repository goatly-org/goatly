import { Link, graphql, type HeadFC, type PageProps } from "gatsby"
import { Seo } from "../components/seo"

type Data = {
  allMarkdownRemark: {
    totalCount: number
    nodes: Array<{
      id: string
      excerpt: string
      fields: { slug: string }
      frontmatter: { title: string; date: string }
    }>
  }
}

export default function IndexPage({ data }: PageProps<Data>) {
  return (
    <section>
      <h1>Blog posts ({data.allMarkdownRemark.totalCount})</h1>
      <ul>
        {data.allMarkdownRemark.nodes.map((post) => (
          <li key={post.id}>
            <Link to={post.fields.slug}>{post.frontmatter.title}</Link>{" "}
            <small>{post.frontmatter.date}</small>
            <p>{post.excerpt}</p>
          </li>
        ))}
      </ul>
    </section>
  )
}

export const Head: HeadFC = () => <Seo title="Home" />

export const query = graphql`
  query IndexPage {
    allMarkdownRemark(sort: { frontmatter: { date: DESC } }) {
      totalCount
      nodes {
        id
        excerpt(pruneLength: 80)
        fields {
          slug
        }
        frontmatter {
          title
          date(formatString: "MMMM DD, YYYY")
        }
      }
    }
  }
`
