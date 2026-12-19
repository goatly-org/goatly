import * as React from "react"
import { graphql, Link, type PageProps } from "gatsby"
import { MDXProvider } from "@mdx-js/react"
import { Callout } from "../components/callout"

// components that MDX content gets through MDXProvider: <Callout> without an import, and every h2
const components = {
  Callout,
  h2: (props: React.ComponentProps<"h2">) => <h2 className="post-heading" {...props} />,
}

type Data = {
  mdx: {
    frontmatter: { title: string; date: string }
    tableOfContents: { items?: { url: string; title: string }[] }
    headings: { value: string; depth: number }[]
    timeToRead: number
    wordCount: { words: number }
  }
}

export default function PostTemplate({ data, children }: PageProps<Data>) {
  return (
    <main>
      <h1 className="post-title">{data.mdx.frontmatter.title}</h1>
      <time>{data.mdx.frontmatter.date}</time>
      <nav className="toc">
        {data.mdx.tableOfContents.items?.map((item) => (
          <a key={item.url} href={item.url}>
            {item.title}
          </a>
        ))}
      </nav>
      <p className="stats">
        {data.mdx.wordCount.words} words, {data.mdx.timeToRead} min,{" "}
        {data.mdx.headings.map((h) => `h${h.depth}:${h.value}`).join(" ")}
      </p>
      <MDXProvider components={components}>
        <article>{children}</article>
      </MDXProvider>
      <Link to="/">Back</Link>
    </main>
  )
}

export const Head = ({ data }: PageProps<Data>) => <title>{data.mdx.frontmatter.title}</title>

export const query = graphql`
  query PostById($id: String!) {
    mdx(id: { eq: $id }) {
      frontmatter {
        title
        date(formatString: "YYYY-MM-DD")
      }
      tableOfContents
      headings {
        value
        depth
      }
      timeToRead
      wordCount {
        words
      }
    }
  }
`
