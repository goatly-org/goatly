import type { ReactNode } from "react"
import { Link } from "gatsby"

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <>
      {/* view-transition-name: site-header (styles.css): the header stays put while the page changes */}
      <header className="site-header">
        <Link to="/" className="brand">
          The goat herd
        </Link>
        <nav>
          <Link to="/" activeClassName="active">
            Herd
          </Link>
          {/* no view transition for this link: the page is swapped at once */}
          <Link to="/about/" activeClassName="active" viewTransition={false} id="to-about">
            About
          </Link>
        </nav>
      </header>
      <main>{children}</main>
    </>
  )
}
