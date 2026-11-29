import React, { useEffect, useRef } from "react"
import lib, { reveal } from "browser-only-lib"
import local, { localMessage } from "../browser-only-local"

// Both imports are empty modules during SSR (null-loader rules in gatsby-node.js) and only used in
// the browser, in an effect.
export default function Index() {
  const revealRef = useRef(null)
  const localRef = useRef(null)
  useEffect(() => {
    reveal(revealRef.current)
    localRef.current.textContent = `${local()} | ${localMessage} | ${lib.version}`
  }, [])
  return (
    <main>
      <h1 id="title">Rendered without window</h1>
      <p id="reveal" ref={revealRef}>
        not revealed
      </p>
      <p id="local" ref={localRef} />
    </main>
  )
}
