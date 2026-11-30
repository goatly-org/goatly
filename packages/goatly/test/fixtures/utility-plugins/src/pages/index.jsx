import { graphql } from "gatsby"
import { Helmet } from "react-helmet-async"

export default function Home({ data }) {
  return (
    <main>
      <Helmet>
        <title>Home from Helmet</title>
        <meta name="description" content="Set with react-helmet-async" />
      </Helmet>
      <h1>Home</h1>
      <ul id="authors">
        {data.allAuthorsYaml.nodes.map((a) => (
          <li key={a.name}>
            {a.name} ({a.role})
          </li>
        ))}
      </ul>
      <ul id="links">
        {data.allLinksJson.nodes.map((l) => (
          <li key={l.url}>
            <a href={l.url}>{l.label}</a>
          </li>
        ))}
      </ul>
    </main>
  )
}

export const query = graphql`
  {
    allAuthorsYaml(sort: { name: ASC }) {
      nodes {
        name
        role
      }
    }
    allLinksJson(sort: { label: ASC }) {
      nodes {
        label
        url
      }
    }
  }
`
