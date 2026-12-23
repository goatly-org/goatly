import { graphql, type HeadFC, type PageProps } from "goatly"
import { PageHead } from "../components/page-head"
import { container } from "../components/section"
import { Seo } from "../components/seo"
import type { Heading } from "../components/toc"
import type { DocContext } from "./doc"

interface FeaturesData {
  markdownRemark: { html: string; headings: Heading[] }
}

/** docs/features.md: a group is an h2, a feature an h3 */
export default function FeaturesPage({ data }: PageProps<FeaturesData, DocContext>) {
  const { html, headings } = data.markdownRemark
  // the introduction stands above the index of the features
  const start = html.indexOf("<h2")
  const groups = headings
    .filter((heading) => heading.depth === 2)
    .map((group) => {
      const rest = headings.slice(headings.indexOf(group) + 1)
      const end = rest.findIndex((heading) => heading.depth === 2)
      return { ...group, features: end < 0 ? rest : rest.slice(0, end) }
    })
  return (
    <main className={`${container} pt-12 pb-24 md:pt-16`}>
      <PageHead title="Features">
        <div className="prose" dangerouslySetInnerHTML={{ __html: html.slice(0, start) }} />
      </PageHead>
      <nav aria-label="Features" className="feature-index">
        {groups.map((group) => (
          <div key={group.id}>
            <h2>{group.value}</h2>
            <ul>
              {group.features.map((feature) => (
                <li key={feature.id}>
                  <a href={`#${feature.id}`}>{feature.value}</a>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </nav>
      <article className="prose features" dangerouslySetInnerHTML={{ __html: html.slice(start) }} />
    </main>
  )
}

export const Head: HeadFC<FeaturesData, DocContext> = ({ pageContext, location }) => (
  <Seo
    title="Features | goatly"
    description={pageContext.description}
    pathname={location.pathname}
  />
)

export const query = graphql`
  query Features($id: String!) {
    markdownRemark(id: { eq: $id }) {
      html
      headings {
        id
        value
        depth
      }
    }
  }
`
