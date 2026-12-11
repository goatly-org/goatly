import type { GatsbyBrowser } from "gatsby"
import { PageWrapper, RootWrapper } from "./src/wrappers"
import "./src/global.css"

// called once, like Gatsby: a store or client created here must survive navigations
export const wrapRootElement: GatsbyBrowser["wrapRootElement"] = ({ element }) => {
  const w = window as any
  w.__wrapRootCalls = (w.__wrapRootCalls ?? 0) + 1
  return <RootWrapper>{element}</RootWrapper>
}

export const wrapPageElement: GatsbyBrowser["wrapPageElement"] = ({ element, props }) => (
  <PageWrapper path={props.location.pathname}>{element}</PageWrapper>
)

export const onClientEntry: GatsbyBrowser["onClientEntry"] = () => {
  ;(window as any).__clientEntry = true
  // the focus moves to the new page after a client-side navigation
  document.addEventListener("focusin", (event) => {
    if ((event.target as Element).id === "gatsby-focus-wrapper")
      ((window as any).__order ??= []).push("focus")
  })
}

export const onInitialClientRender: GatsbyBrowser["onInitialClientRender"] = () => {
  ;(window as any).__initialClientRender = true
  // after the effects of the page (like React)
  ;((window as any).__order ??= []).push("onInitialClientRender")
}

export const onRouteUpdate: GatsbyBrowser["onRouteUpdate"] = () => {
  const w = window as any
  ;(w.__order ??= []).push("onRouteUpdate")
  w.__routeUpdates = (w.__routeUpdates ?? 0) + 1
  // the Head of the new page is in <head> before onRouteUpdate runs
  w.__titleAtRouteUpdate = document.title
}

// what React reports through the root options (React 19, Redact; react-dom 18 has none)
const reported = (
  error: unknown,
  errorInfo: { componentStack?: string | null; errorBoundary?: unknown },
) => ({
  message: (error as Error).message,
  componentStack: typeof errorInfo.componentStack === "string" && errorInfo.componentStack !== "",
  errorBoundary: !!errorInfo.errorBoundary,
})

export const onCaughtError: GatsbyBrowser["onCaughtError"] = ({ error, errorInfo }) => {
  ;((window as any).__caughtErrors ??= []).push(reported(error, errorInfo))
}

export const onUncaughtError: GatsbyBrowser["onUncaughtError"] = ({ error, errorInfo }) => {
  ;((window as any).__uncaughtErrors ??= []).push(reported(error, errorInfo))
}
