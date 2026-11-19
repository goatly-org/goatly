import { lazy, Suspense } from "react"
import { Link, type HeadFC } from "gatsby"

const LazyPanel = lazy(() => import("../components/lazy-panel"))

/** React.lazy inside Suspense: the static HTML has the panel in place, not the fallback */
export default function LazyPage() {
  return (
    <main>
      <h1>Lazy</h1>
      <Suspense fallback={<p id="lazy-fallback">Loading…</p>}>
        <LazyPanel />
      </Suspense>
      <Link id="to-home" to="/">
        Home
      </Link>
    </main>
  )
}

export const Head: HeadFC = () => <title>Lazy</title>
