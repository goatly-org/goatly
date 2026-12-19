import { Link, graphql, useStaticQuery } from "gatsby"

/** Shared by the Gatsby pages and, as an island, by the Astro pages. */
export default function Header() {
  // (the fragment is in another file: static queries of src/ can spread the site's fragments)
  const { site } = useStaticQuery(graphql`
    query HeaderQuery {
      site {
        ...SiteTitle
      }
    }
  `)
  return (
    <header>
      <strong data-testid="site-title">{site.siteMetadata.title}</strong>
      <nav>
        <Link to="/" activeClassName="active" data-testid="nav-home">
          Home
        </Link>{" "}
        <Link to="/legacy/" activeClassName="active" data-testid="nav-legacy">
          Legacy
        </Link>{" "}
        <Link to="/about/" activeClassName="active" data-testid="nav-about">
          About
        </Link>{" "}
        <Link to="/notes/first/" activeClassName="active" data-testid="nav-note">
          Note
        </Link>
      </nav>
    </header>
  )
}
