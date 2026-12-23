import type { ReactNode } from "react"
import { graphql, useStaticQuery } from "goatly"
import type { Heading } from "./toc"

/** the features by group, with links to each: a group is an h2 of the page, a feature an h3 */
export function FeatureIndex() {
  const { mdx } = useStaticQuery<{ mdx: { headings: Heading[] } }>(graphql`
    query FeatureIndex {
      mdx(internal: { contentFilePath: { regex: "/src.pages.features.mdx$/" } }) {
        headings {
          id
          value
          depth
        }
      }
    }
  `)
  const groups: Array<Heading & { features: Heading[] }> = []
  for (const heading of mdx.headings) {
    if (heading.depth === 2) groups.push({ ...heading, features: [] })
    if (heading.depth === 3) groups.at(-1)!.features.push(heading)
  }
  return (
    <nav aria-label="Features" className="feature-index">
      {groups.map((group) => (
        <div key={group.id}>
          <p>{group.value}</p>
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
  )
}

/** a feature: its text, and next to it its code */
export function Feature({ children }: { children: ReactNode }) {
  return <section className="feature">{children}</section>
}
