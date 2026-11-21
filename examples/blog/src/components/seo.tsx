import type { ReactNode } from "react"
import { graphql, useStaticQuery } from "gatsby"

export function Seo({
  title,
  description,
  children,
}: {
  title?: string
  description?: string
  children?: ReactNode
}) {
  const { site } = useStaticQuery(
    graphql(`
      query SeoSiteMetadata {
        site {
          siteMetadata {
            title
            description
          }
        }
      }
    `),
  )
  const siteTitle = site!.siteMetadata!.title!
  const fullTitle = title ? `${title} | ${siteTitle}` : siteTitle
  return (
    <>
      <html lang="en" />
      <title>{fullTitle}</title>
      <meta name="description" content={description ?? site!.siteMetadata!.description!} />
      <meta property="og:title" content={fullTitle} />
      {children}
    </>
  )
}
