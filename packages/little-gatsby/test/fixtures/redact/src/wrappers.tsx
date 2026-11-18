import { createContext, useEffect, type ReactNode } from "react"

export const RootContext = createContext("missing")

/** wrapRootElement – also wraps the Head export (its DOM wrapper is dropped from <head>) */
export function RootWrapper({ children }: { children: ReactNode }) {
  return (
    <RootContext.Provider value="root-ctx">
      {/* the first markup of the page: hoisted into <head> (like React 19, little-gatsby's patch) */}
      <link rel="preconnect" href="https://fonts.example.com" />
      <div className="theme">{children}</div>
      <AfterPage />
    </RootContext.Provider>
  )
}

/** rendered after the page by wrapRootElement: its effect runs before onInitialClientRender */
function AfterPage() {
  useEffect(() => {
    ;((window as any).__order ??= []).push("after page effect")
  }, [])
  return null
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
