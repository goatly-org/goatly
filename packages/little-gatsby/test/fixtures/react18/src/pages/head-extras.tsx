import type { HeadFC } from "gatsby"
import { Seo } from "../components/seo"

/** Head elements React 19 leaves in the body (scripts, styles) – only full page loads in tests */
export default function HeadExtras() {
  return (
    <main>
      <h1>Extras</h1>
    </main>
  )
}

export const Head: HeadFC = () => (
  <>
    <Seo title="Extras" />
    <script type="application/ld+json">
      {JSON.stringify({ "@type": "WebSite", name: 'R18 <site> & "co"' })}
    </script>
    <style>{"main>h1{color:rgb(1, 2, 3)}"}</style>
    <script id="head-counter">{"window.__headRuns=(window.__headRuns||0)+1"}</script>
    <meta id="dup" name="dup" content="a" />
    <meta id="dup" name="dup" content="b" />
  </>
)
