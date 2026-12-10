import { createContext, useEffect, type ReactNode } from "react"

export const RootContext = createContext("missing")

/** wrapRootElement – also wraps the Head export (its DOM wrapper is dropped from <head>) */
export function RootWrapper({ children }: { children: ReactNode }) {
  return (
    <RootContext.Provider value="root-ctx">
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

/**
 * wrapPageElement – the marker paragraph is the hydration probe (it must survive hydration); its
 * effect counts the pages whose effects ran
 */
export function PageWrapper({ path, children }: { path: string; children: ReactNode }) {
  useEffect(() => {
    const w = window as any
    w.__pageEffects = (w.__pageEffects ?? 0) + 1
  }, [path])
  return (
    <div data-testid="page-wrapper" data-path={path}>
      <p id="ssr-marker">marker</p>
      {children}
    </div>
  )
}
