import { useEffect, useRef } from "react"
import { Link, graphql, useStaticQuery } from "goatly"

export interface DocsPage {
  title: string
  path: string
  description: string
}

/** the groups and pages of the docs, in the order of docs/README.md (gatsby-node.ts) */
export function useDocsGroups() {
  const { allDocsGroup } = useStaticQuery<{
    allDocsGroup: { nodes: Array<{ title: string; pages: DocsPage[] }> }
  }>(graphql`
    query DocsGroups {
      allDocsGroup(sort: { order: ASC }) {
        nodes {
          title
          pages {
            title
            path
            description
          }
        }
      }
    }
  `)
  return allDocsGroup.nodes
}

/** the sidebar of the docs */
export function DocsNav() {
  const nav = useRef<HTMLElement>(null)
  // the sidebar is higher than most screens: scroll it to the page that is open
  useEffect(() => {
    const sidebar = nav.current!.parentElement!
    const link = nav.current!.querySelector<HTMLElement>(".is-active")
    if (!link || sidebar.scrollHeight <= sidebar.clientHeight) return
    const { bottom } = link.getBoundingClientRect()
    const overflow = bottom - sidebar.getBoundingClientRect().bottom
    if (overflow > 0) sidebar.scrollTop += overflow + sidebar.clientHeight / 2
  }, [])
  return (
    <nav ref={nav} aria-label="Docs" className="docs-nav">
      {useDocsGroups().map((group) => (
        <div key={group.title}>
          <h2>{group.title}</h2>
          <ul>
            {group.pages.map((page) => (
              <li key={page.path}>
                <Link to={page.path} activeClassName="is-active">
                  {page.title}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </nav>
  )
}
