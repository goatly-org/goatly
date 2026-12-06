import { useState } from "react"
import { Link, Script, withPrefix } from "gatsby"
// (develop: CSS of a page, in the server-rendered HTML of its first request)
import "../components/scripts.css"

// (an idle script also runs after its page was left, like in Gatsby: then the element is gone)
const set = (id: string, text: string) =>
  `{ const el = document.getElementById(${JSON.stringify(id)}); if (el) el.textContent = ${JSON.stringify(text)} }`

export default function Scripts() {
  const [loaded, setLoaded] = useState("pending")
  return (
    <>
      <h1>Scripts</h1>
      <p id="post-hydrate-target">pending</p>
      <p id="idle-target">pending</p>
      <p id="off-main-thread-target">pending</p>
      <p id="src-loaded">{loaded}</p>
      <Script id="ks-post-hydrate" strategy="post-hydrate">
        {`window.__ksInlineRuns = (window.__ksInlineRuns || 0) + 1; ${set("post-hydrate-target", "post-hydrate ran")}`}
      </Script>
      <Script id="ks-idle" strategy="idle">
        {set("idle-target", "idle ran")}
      </Script>
      {/* Partytown in Gatsby: runs on the main thread in goatly */}
      <Script id="ks-off-main-thread" strategy="off-main-thread" forward={["dataLayer.push"]}>
        {set("off-main-thread-target", "off-main-thread ran on the main thread")}
      </Script>
      <Script src={withPrefix("/ks-script.js")} onLoad={() => setLoaded("loaded")} />
      {/* no id: runs on every mount (like gatsby-script) */}
      <Script>{"window.__ksAnonRuns = (window.__ksAnonRuns || 0) + 1"}</Script>
      <Link to="/about" id="to-about">
        About
      </Link>
    </>
  )
}

export const Head = () => <title>Scripts</title>
