import { Link } from "gatsby"

// gatsby-plugin-layout's `component`: it wraps every page and stays mounted between pages.
export default function Layout({ children, location }) {
  return (
    <div id="layout" data-path={location.pathname}>
      <nav>
        <Link id="to-home" to="/">
          Home
        </Link>{" "}
        <Link id="to-about" to="/about/">
          About
        </Link>
      </nav>
      {children}
    </div>
  )
}
