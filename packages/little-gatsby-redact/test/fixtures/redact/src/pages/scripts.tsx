import { useState } from "react"
import { Link, Script, type HeadFC } from "gatsby"

const set = (id: string, text: string) =>
  `document.getElementById(${JSON.stringify(id)}).textContent = ${JSON.stringify(text)}`

export default function Scripts() {
  const [loaded, setLoaded] = useState("pending")
  return (
    <main>
      <h1>Scripts</h1>
      <p id="post-hydrate-target">pending</p>
      <p id="idle-target">pending</p>
      <p id="html-target">pending</p>
      <p id="src-loaded">{loaded}</p>
      <Script id="redact-post-hydrate" strategy="post-hydrate">
        {`window.__inlineRuns = (window.__inlineRuns || 0) + 1; ${set("post-hydrate-target", "post-hydrate ran")}`}
      </Script>
      <Script id="redact-idle" strategy="idle">
        {set("idle-target", "idle ran")}
      </Script>
      <Script
        id="redact-html"
        dangerouslySetInnerHTML={{ __html: set("html-target", "dangerouslySetInnerHTML ran") }}
      />
      <Script src="/ext-script.js" onLoad={() => setLoaded("loaded")} />
      <Link id="to-home" to="/">
        Home
      </Link>
    </main>
  )
}

export const Head: HeadFC = () => <title>Scripts</title>
