import { createContext, memo, useEffect, useState, type ReactNode } from "react"
import { graphql, useStaticQuery } from "gatsby"

export const RootContext = createContext("missing")

/**
 * A memoized static query consumer inside wrapRootElement: navigations must not re-render it (the
 * runtime's context values only change when what they carry does).
 */
const StaticQueryProbe = memo(function StaticQueryProbe() {
  const data = useStaticQuery(graphql`
    query StaticQueryProbe {
      site {
        siteMetadata {
          title
        }
      }
    }
  `)
  // no dependencies: runs after every committed render
  useEffect(() => {
    const w = window as any
    w.__staticQueryProbeRenders = (w.__staticQueryProbeRenders ?? 0) + 1
  })
  return (
    <span hidden data-testid="sq-probe">
      {data.site.siteMetadata.title}
    </span>
  )
})

/** wrapRootElement – also wraps the Head export (its DOM wrapper is dropped from <head>) */
export function RootWrapper({ children }: { children: ReactNode }) {
  return (
    <RootContext.Provider value="root-ctx">
      <div className="theme">
        <StaticQueryProbe />
        {children}
      </div>
    </RootContext.Provider>
  )
}

/** wrapPageElement – the marker paragraph is the hydration probe (it must survive hydration) */
export function PageWrapper({ path, children }: { path: string; children: ReactNode }) {
  return (
    <div data-testid="page-wrapper" data-path={path}>
      <p id="ssr-marker">marker</p>
      {children}
    </div>
  )
}

/**
 * Renders its children after a delay, like redux-persist's `PersistGate`: nothing on the server and
 * in the hydration (wraps the root of /deferred-root/, see wrapRootElement)
 */
export function DeferredRoot({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), 300)
    return () => clearTimeout(timer)
  }, [])
  return <>{ready ? children : null}</>
}
