import { createContext, Suspense, use, useContext, useState } from "react"
import type { HeadFC } from "gatsby"

/** A suspense cache kept in component state (like a query client in useState) above the boundary */
const CacheContext = createContext<Map<string, Promise<string>>>(new Map())

function Greeting() {
  const cache = useContext(CacheContext)
  if (!cache.has("greeting"))
    cache.set(
      "greeting",
      new Promise((r) => setTimeout(() => r("Hello from a suspense cache"), 10)),
    )
  return <p id="greeting">{use(cache.get("greeting")!)}</p>
}

export default function SuspenseData() {
  const [cache] = useState(() => new Map<string, Promise<string>>())
  return (
    <CacheContext.Provider value={cache}>
      <main>
        <h1>Suspense data</h1>
        <Suspense fallback={<p id="greeting-fallback">Loading…</p>}>
          <Greeting />
        </Suspense>
      </main>
    </CacheContext.Provider>
  )
}

export const Head: HeadFC = () => <title>Suspense data</title>
