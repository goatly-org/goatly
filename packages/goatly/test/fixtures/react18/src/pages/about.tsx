import { Link, type HeadFC } from "gatsby"
import { Seo } from "../components/seo"

export default function About() {
  return (
    <main>
      <h1>About</h1>
      <Link id="to-home" to="/">
        Home
      </Link>{" "}
      <Link id="to-home-instant" to="/" viewTransition={false}>
        Home without a view transition
      </Link>{" "}
      <Link id="to-home-back" to="/" viewTransition={{ types: ["slide", "back"] }}>
        Back home
      </Link>{" "}
      <a id="to-about-end" href="#about-end">
        End
      </a>
      {/* tall enough to scroll (scroll restoration tests) */}
      <div style={{ height: "3000px" }} />
      <p id="about-end">End</p>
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
