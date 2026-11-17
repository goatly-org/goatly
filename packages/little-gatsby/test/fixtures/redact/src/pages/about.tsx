import { useEffect } from "react"
import { Link, type HeadFC } from "gatsby"
import { Seo } from "../components/seo"

export default function About() {
  useEffect(() => {
    ;((window as any).__order ??= []).push("about effect")
  }, [])
  return (
    <main>
      <h1>About</h1>
      <Link id="to-home" to="/">
        Home
      </Link>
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
