import { Link } from "gatsby"

// shared by the pages: a chunk of its own, which each page's files in webpack.stats.json and
// getResourceURLsForPathname list
export default function Layout({ children }) {
  return (
    <div>
      <nav>
        <Link to="/">Home</Link> <Link to="/about/">About</Link>{" "}
        <Link to="/posts/first/">First</Link> <Link to="/posts/second/">Second</Link>
      </nav>
      <main>{children}</main>
    </div>
  )
}
