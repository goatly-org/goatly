import { Link, graphql, type HeadProps, type PageProps } from "gatsby"
import { Seo } from "../components/seo"

type Post = { fields: { slug: string }; frontmatter: { title: string } }
type Data = {
  markdownRemark: {
    html: string
    timeToRead: number
    frontmatter: { title: string; date: string; tags: string[] | null; description: string | null }
  }
  previous: Post | null
  next: Post | null
}

export default function BlogPost({ data }: PageProps<Data>) {
  const post = data.markdownRemark
  return (
    <article>
      <h1>{post.frontmatter.title}</h1>
      <p>
        <time>{post.frontmatter.date}</time> · {post.timeToRead} min read
      </p>
      <div dangerouslySetInnerHTML={{ __html: post.html }} />
      {post.frontmatter.tags && <p data-testid="tags">Tags: {post.frontmatter.tags.join(", ")}</p>}
      <nav>
        {data.previous && (
          <Link to={data.previous.fields.slug}>← {data.previous.frontmatter.title}</Link>
        )}{" "}
        {data.next && <Link to={data.next.fields.slug}>{data.next.frontmatter.title} →</Link>}
      </nav>
    </article>
  )
}

export function Head({ data }: HeadProps<Data>) {
  return (
    <Seo
      title={data.markdownRemark.frontmatter.title}
      description={data.markdownRemark.frontmatter.description ?? undefined}
    />
  )
}

export const pageQuery = graphql`
  query BlogPostBySlug($id: String!, $previousPostId: String, $nextPostId: String) {
    markdownRemark(id: { eq: $id }) {
      html
      timeToRead
      frontmatter {
        title
        date(formatString: "MMMM DD, YYYY")
        tags
        description
      }
    }
    previous: markdownRemark(id: { eq: $previousPostId }) {
      ...PostLink
    }
    next: markdownRemark(id: { eq: $nextPostId }) {
      ...PostLink
    }
  }

  fragment PostLink on MarkdownRemark {
    fields {
      slug
    }
    frontmatter {
      title
    }
  }
`
