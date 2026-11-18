import { Link, type HeadFC } from "gatsby"
import { Seo } from "../components/seo"

/** Scripts and styles in the Head export (synced into <head> like every Head element) */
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
      {JSON.stringify({ "@type": "WebSite", name: 'Redact <site> & "co"' })}
    </script>
    <style>{"main>h1{color:rgb(1, 2, 3)}"}</style>
    {/* a resource: Redact adopts it in the browser, the Head sync leaves it alone */}
    <link rel="stylesheet" href="/head.css" precedence="default" />
    <script id="head-counter">{"window.__headRuns=(window.__headRuns||0)+1"}</script>
    {/* text the server has to write differently: still the same element, it runs once */}
    <script id="head-close">
      {
        'window.__closeRuns=(window.__closeRuns||0)+1;window.__close="</script>";window.__comment="<!-- c -->"'
      }
    </script>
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
