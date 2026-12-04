import { Link, type HeadFC } from "gatsby"
import { Seo } from "../components/seo"

export default function About() {
  return (
    <main>
      <h1>About</h1>
      <Link id="to-home" to="/">
        Home
      </Link>
      {/* tall enough to scroll (scroll restoration tests) */}
      <div style={{ height: "3000px" }} />
    </main>
  )
}

export const Head: HeadFC = () => (
  <>
    <Seo title="About" description="About page" />
    <html lang="fr" />
    <body className="about-body" />
  </>
)
