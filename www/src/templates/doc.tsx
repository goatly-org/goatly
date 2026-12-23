import { Link, graphql, type HeadFC, type PageProps } from "goatly"
import { DocsNav, useDocsGroups } from "../components/docs-nav"
import { link, shell } from "../components/layout"
import { Seo } from "../components/seo"
import { Toc, type Heading } from "../components/toc"

/** what gatsby-node.ts gives to the pages made from the Markdown files of the repository */
export interface DocContext {
  id: string
  title: string
  description: string
  /** the file on GitHub */
  source: string
}

interface DocData {
  markdownRemark: { html: string; headings: Heading[] }
}

/** the pages before and after this one in the sidebar */
function Neighbours({ pathname }: { pathname: string }) {
  const pages = useDocsGroups().flatMap((group) => group.pages)
  const index = pages.findIndex((page) => page.path === pathname)
  const previous = pages[index - 1]
  const next = pages[index + 1]
  return (
    <nav aria-label="Previous and next page" className="doc-neighbours">
      {previous && (
        <Link to={previous.path} rel="prev">
          <span>Previous</span>
          {previous.title}
        </Link>
      )}
      {next && (
        <Link to={next.path} rel="next">
          <span>Next</span>
          {next.title}
        </Link>
      )}
    </nav>
  )
}

export default function DocPage({ data, pageContext, path }: PageProps<DocData, DocContext>) {
  const { html, headings } = data.markdownRemark
  const sections = headings.filter((heading) => heading.depth === 2 || heading.depth === 3)
  const group = useDocsGroups().find((group) => group.pages.some((page) => page.path === path))
  return (
    <div className={`${shell} doc-layout`}>
      <details className="doc-menu lg:hidden">
        <summary>All docs</summary>
        <DocsNav />
      </details>
      <aside className="doc-sidebar hidden lg:block">
        <DocsNav />
      </aside>
      <main className="min-w-0">
        <p className="doc-group">{group?.title}</p>
        <h1 className="doc-title text-balance">{pageContext.title}</h1>
        {sections.length > 1 && (
          <details className="doc-menu xl:hidden">
            <summary>On this page</summary>
            <Toc headings={sections} />
          </details>
        )}
        <article className="prose" dangerouslySetInnerHTML={{ __html: html }} />
        <p className="doc-source">
          <a href={pageContext.source.replace("/blob/", "/edit/")} className={link}>
            Edit this page on GitHub
          </a>
        </p>
        <Neighbours pathname={path} />
      </main>
      <aside className="doc-sidebar hidden xl:block">
        {sections.length > 1 && <Toc headings={sections} />}
      </aside>
    </div>
  )
}

export const Head: HeadFC<DocData, DocContext> = ({ pageContext, location }) => (
  <Seo
    title={`${pageContext.title} | goatly`}
    description={pageContext.description}
    pathname={location.pathname}
  />
)

export const query = graphql`
  query Doc($id: String!) {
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
