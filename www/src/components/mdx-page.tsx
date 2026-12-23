import type { ReactNode } from "react"
import type { HeadProps, PageProps } from "goatly"
import { PageHead } from "./page-head"
import { container } from "./section"
import { Seo } from "./seo"

/** the frontmatter of an MDX file in src/pages */
interface Frontmatter {
  title: string
  description: string
}
type Context = { frontmatter: Frontmatter }

/**
 * The layout of the MDX files in src/pages: `export { default, Head } from "../components/mdx-page"`.
 * The first paragraph of the file introduces the page.
 */
export default function MdxPage({
  pageContext,
  children,
}: PageProps<object, Context> & { children: ReactNode }) {
  return (
    <main className={`${container} pt-12 pb-24 md:pt-16`}>
      <PageHead title={pageContext.frontmatter.title} />
      <article className="prose mdx-page">{children}</article>
    </main>
  )
}

export function Head({ pageContext, location }: HeadProps<object, Context>) {
  const { title, description } = pageContext.frontmatter
  return <Seo title={`${title} | goatly`} description={description} pathname={location.pathname} />
}
