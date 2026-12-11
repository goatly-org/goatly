import { Link, type HeadFC } from "gatsby"
import { Seo } from "../components/seo"

/** A page taller than the window: scrolling to a hash target and restoring the position. */
export default function Long() {
  return (
    <main>
      <h1>Long</h1>
      <div style={{ height: "3000px" }} />
      <h2 id="target">Target</h2>
      <div style={{ height: "3000px" }} />
      <Link id="long-to-home" to="/">
        Home
      </Link>
    </main>
  )
}

export const Head: HeadFC = () => <Seo title="Long" description="A long page" />
