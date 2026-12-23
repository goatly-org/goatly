import { graphql, useStaticQuery, withPrefix } from "goatly"

/** the tags of a page's <head> */
export function Seo({
  title,
  description,
  pathname,
}: {
  title: string
  description: string
  pathname: string
}) {
  const { site } = useStaticQuery<{ site: { siteMetadata: { siteUrl: string } } }>(graphql`
    query SiteUrl {
      site {
        siteMetadata {
          siteUrl
        }
      }
    }
  `)
  const url = site.siteMetadata.siteUrl + pathname
  return (
    <>
      <title>{title}</title>
      <meta name="description" content={description} />
      <link rel="canonical" href={url} />
      <meta property="og:title" content={title} />
      <meta property="og:description" content={description} />
      <meta property="og:url" content={url} />
      <meta name="theme-color" content="#1E2227" />
      <link rel="icon" href={withPrefix("/favicon.ico")} sizes="48x48" />
      <link rel="icon" href={withPrefix("/favicon.svg")} type="image/svg+xml" />
      <link rel="apple-touch-icon" href={withPrefix("/apple-touch-icon.png")} />
      <link rel="manifest" href={withPrefix("/site.webmanifest")} />
    </>
  )
}
