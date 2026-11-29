import * as ReactDOM from "react-dom"
import { Link, type HeadFC } from "gatsby"
import { Seo } from "../components/seo"

// React 19 cannot hydrate inline script text containing "</script>" (it renders it differently on
// the server): that element is only rendered with React 18
const react18 = typeof (ReactDOM as { preinit?: unknown }).preinit !== "function"

/** Head elements React 19 leaves in the body (scripts, styles) – only full page loads in tests */
export default function HeadExtras() {
  return (
    <main>
      <h1>Extras</h1>
      <Link id="to-home" to="/">
        Home
      </Link>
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
    {/* text the server has to write differently: still the same element, it runs once */}
    {react18 && (
      <script id="head-close">
        {'window.__closeRuns=(window.__closeRuns||0)+1;window.__close="</script>"'}
      </script>
    )}
    <script
      id="head-amp"
      dangerouslySetInnerHTML={{
        __html: 'window.__ampRuns=(window.__ampRuns||0)+1;window.__amp="Q&amp;A"',
      }}
    />
    <meta id="dup" name="dup" content="a" />
    <meta id="dup" name="dup" content="b" />
  </>
)
