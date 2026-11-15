import { useId, type ReactNode } from "react"
import { Link, graphql, useStaticQuery } from "gatsby"
import * as styles from "./layout.module.css"

export default function Layout({
  children,
  location,
}: {
  children: ReactNode
  location: { pathname: string }
}) {
  const data = useStaticQuery<{ site: { siteMetadata: { title: string } } }>(graphql`
    query LayoutSiteTitle {
      site {
        siteMetadata {
          title
        }
      }
    }
  `)
  const searchId = useId()
  return (
    <div className={styles.wrapper}>
      <header className={styles.header}>
        <Link to="/" className={styles.brand}>
          {data.site.siteMetadata.title}
        </Link>
        <nav>
          <Link to="/" activeClassName={styles.active}>
            Home
          </Link>{" "}
          <Link to="/about/" activeClassName={styles.active}>
            About
          </Link>{" "}
          <Link to="/app/profile/42/" activeClassName={styles.active} partiallyActive>
            App
          </Link>
        </nav>
        <label htmlFor={searchId} className={styles.search}>
          Search <input id={searchId} data-testid="layout-search" placeholder="…" />
        </label>
      </header>
      <main data-pathname={location.pathname}>{children}</main>
      <footer className={styles.footer}>Built with little-gatsby</footer>
    </div>
  )
}
