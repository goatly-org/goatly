import { useId, useState } from "react"
import { graphql, useStaticQuery, type HeadFC, type QueryResult } from "gatsby"
import { Seo } from "../components/seo"

export default function AboutPage() {
  const id = useId()
  const [count, setCount] = useState(0)
  // a tag (Gatsby's form) typed by the name of its query
  const { site } = useStaticQuery<QueryResult<"AboutAuthor">>(graphql`
    query AboutAuthor {
      site {
        siteMetadata {
          author {
            name
          }
        }
      }
    }
  `)
  return (
    <section>
      <h1>About</h1>
      <p>
        Written by <strong>{site!.siteMetadata!.author!.name}</strong>.
      </p>
      <label htmlFor={id}>Your name</label> <input id={id} data-testid="about-input" />
      <p>
        <button type="button" data-testid="counter" onClick={() => setCount((c) => c + 1)}>
          Clicked {count} times
        </button>
      </p>
    </section>
  )
}

export const Head: HeadFC = ({ location }) => (
  <Seo title="About" description={`About page at ${location.pathname}`}>
    <meta name="robots" content="index,follow" />
    <script type="application/ld+json">
      {JSON.stringify({ "@type": "Person", name: "Ada Lovelace" })}
    </script>
  </Seo>
)
