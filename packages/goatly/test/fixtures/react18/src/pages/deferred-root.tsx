import type { HeadFC } from "gatsby"
import { Seo } from "../components/seo"

/** its root renders after hydration (DeferredRoot, see wrapRootElement): scroll restoration tests */
export default function DeferredRootPage() {
  return (
    <main>
      <h1>Deferred root</h1>
      <div style={{ height: "3000px" }} />
      <p id="deferred-target">Target</p>
      <div style={{ height: "1000px" }} />
    </main>
  )
}

export const Head: HeadFC = () => <Seo title="Deferred root" description="Deferred root page" />
