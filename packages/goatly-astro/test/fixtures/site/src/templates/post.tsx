import { graphql, type HeadFC, type PageProps } from "gatsby"
import Header from "../components/header"

type Data = { markdownRemark: { html: string; frontmatter: { title: string } } }

export default function Post({ data }: PageProps<Data>) {
  const post = data.markdownRemark
  return (
    <main>
      <Header />
      <h1>{post.frontmatter.title}</h1>
      <article dangerouslySetInnerHTML={{ __html: post.html }} />
    </main>
  )
}

export const Head: HeadFC<Data> = ({ data }) => (
  <title>{data.markdownRemark.frontmatter.title}</title>
)

export const query = graphql`
  query PostQuery($id: String!) {
    markdownRemark(id: { eq: $id }) {
      html
      frontmatter {
        title
      }
    }
  }
`
