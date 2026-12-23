import { useEffect, useRef, useState } from "react"
import { graphql, type HeadFC, type PageProps } from "goatly"
import { link, shell } from "../components/layout"
import { PageHead } from "../components/page-head"
import { Seo } from "../components/seo"
import { Toc, type Heading } from "../components/toc"
import type { DocContext } from "./doc"

interface CompatibilityData {
  markdownRemark: { html: string; headings: Heading[] }
}

/**
 * Shows only the table rows that contain `search`, with the headings above their tables. Returns
 * how many there are.
 */
function filterRows(article: HTMLElement, search: string): number {
  const needle = search.trim().toLowerCase()
  let count = 0
  /** the headings that lead to the table: an h2, and an h3 below it */
  let headings: HTMLElement[] = []
  for (const element of article.children as Iterable<HTMLElement> & HTMLCollection) {
    const level = Number(/^H([23])$/.exec(element.tagName)?.[1] ?? 0)
    if (level) headings = [...headings.filter((h) => Number(h.tagName[1]) < level), element]
    element.hidden = needle !== ""
    if (!element.matches(".table-scroll")) continue
    let matches = 0
    for (const row of element.querySelectorAll<HTMLElement>("tbody tr")) {
      row.hidden = !row.textContent.toLowerCase().includes(needle)
      if (!row.hidden) matches++
    }
    // (the first table explains the statuses)
    if (matches === 0 || headings.length === 0) continue
    count += matches
    for (const shown of [element, ...headings]) shown.hidden = false
  }
  return count
}

/** docs/compatibility.md */
export default function CompatibilityPage({
  data,
  pageContext,
}: PageProps<CompatibilityData, DocContext>) {
  const { html, headings } = data.markdownRemark
  const article = useRef<HTMLElement>(null)
  const [search, setSearch] = useState("")
  const [count, setCount] = useState(0)
  useEffect(() => setCount(filterRows(article.current!, search)), [search])
  const sections = headings.filter((heading) => heading.depth === 2 || heading.depth === 3)
  return (
    <div className={`${shell} pt-12 md:pt-16`}>
      <PageHead title="Gatsby compatibility" />
      <div className="doc-layout doc-layout-wide">
        {/* a link to a section shows all rows again: the section may be hidden */}
        <aside className="doc-sidebar hidden lg:block" onClick={() => setSearch("")}>
          <Toc headings={sections} />
        </aside>
        <main className="min-w-0">
          <div className="filter">
            <label htmlFor="filter">Find an API, option, or plugin</label>
            <input
              id="filter"
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="onCreatePage"
              autoComplete="off"
              spellCheck={false}
            />
            <p role="status">
              {search.trim() && (count === 1 ? "1 match" : `${count || "No"} matches`)}
            </p>
          </div>
          <article
            ref={article}
            className="prose prose-wide"
            dangerouslySetInnerHTML={{ __html: html }}
          />
          <p className="doc-source">
            <a href={pageContext.source.replace("/blob/", "/edit/")} className={link}>
              Edit this page on GitHub
            </a>
          </p>
        </main>
      </div>
    </div>
  )
}

export const Head: HeadFC<CompatibilityData, DocContext> = ({ pageContext, location }) => (
  <Seo
    title="Gatsby compatibility | goatly"
    description={pageContext.description}
    pathname={location.pathname}
  />
)

export const query = graphql`
  query Compatibility($id: String!) {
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
