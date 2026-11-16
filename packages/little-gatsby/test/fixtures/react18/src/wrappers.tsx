import { createContext, type ReactNode } from "react"

export const RootContext = createContext("missing")

/** wrapRootElement – also wraps the Head export (its DOM wrapper is dropped from <head>) */
export function RootWrapper({ children }: { children: ReactNode }) {
  return (
    <RootContext.Provider value="root-ctx">
      <div className="theme">{children}</div>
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
