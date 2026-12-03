// imports CSS of its own: only the "in develop" test that checks the first render requests it
import { lazy, Suspense } from "react"
import "../styles/page-css.css"
import * as styles from "../styles/page-css.module.css"

const LazyStyled = lazy(() => import("../components/lazy-styled"))

export default function PageCss() {
  return (
    <main>
      <h1 id="page-css" className={styles.title}>
        Page CSS
      </h1>
      <Suspense fallback={null}>
        <LazyStyled />
      </Suspense>
    </main>
  )
}
