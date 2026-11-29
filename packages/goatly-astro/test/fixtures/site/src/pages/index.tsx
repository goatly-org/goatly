import { Link, graphql, type HeadFC, type PageProps } from "gatsby"
import Header from "../components/header"

type Data = {
  allMarkdownRemark: {
    nodes: Array<{ id: string; fields: { slug: string }; frontmatter: { title: string } }>
  }
}

export default function Home({ data }: PageProps<Data>) {
  return (
    <main>
      <Header />
      <h1>Gatsby home</h1>
      <ul>
        {data.allMarkdownRemark.nodes.map((post) => (
          <li key={post.id}>
            <Link to={`/blog/${post.fields.slug}/`}>{post.frontmatter.title}</Link>
          </li>
        ))}
      </ul>
    </main>
  )
}

export const Head: HeadFC = () => <title>Gatsby home</title>

export const query = graphql`
  query HomeQuery {
    allMarkdownRemark(sort: { frontmatter: { date: ASC } }) {
      nodes {
        id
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
