import type { GatsbyBrowser } from "gatsby"
import { DeferredRoot, PageWrapper, RootWrapper } from "./src/wrappers"
import "./src/global.css"

// called once, like Gatsby: a store or client created here must survive navigations
export const wrapRootElement: GatsbyBrowser["wrapRootElement"] = ({ element, pathname }) => {
  const w = window as any
  w.__wrapRootCalls = (w.__wrapRootCalls ?? 0) + 1
  return (
    <RootWrapper>
      {pathname === "/deferred-root/" ? <DeferredRoot>{element}</DeferredRoot> : element}
    </RootWrapper>
  )
}

export const wrapPageElement: GatsbyBrowser["wrapPageElement"] = ({ element, props }) => (
  <PageWrapper path={props.location.pathname}>{element}</PageWrapper>
)

export const onClientEntry: GatsbyBrowser["onClientEntry"] = () => {
  ;(window as any).__clientEntry = true
}

export const onInitialClientRender: GatsbyBrowser["onInitialClientRender"] = () => {
  ;(window as any).__initialClientRender = true
}

export const onRouteUpdate: GatsbyBrowser["onRouteUpdate"] = () => {
  const w = window as any
  w.__routeUpdates = (w.__routeUpdates ?? 0) + 1
  // the Head of the new page is in <head> before onRouteUpdate runs
  w.__titleAtRouteUpdate = document.title
  w.__pageAtRouteUpdate = !!document.getElementById("gatsby-focus-wrapper")
}

// goatly: the view transitions of client-side navigations (viewTransitions in gatsby-config)
export const onViewTransition: GatsbyBrowser["onViewTransition"] = ({
  viewTransition,
  location,
  prevLocation,
  direction,
}) => {
  const heading = () => document.querySelector("h1")?.textContent ?? null
  const record: Record<string, unknown> = {
    to: location.pathname,
    from: prevLocation?.pathname ?? null,
    direction,
    types: Array.from(viewTransition.types),
    // the browser has not captured the old page yet: it is still in the document
    oldPage: heading(),
  }
  const w = window as any
  ;(w.__viewTransitions ??= []).push(record)
  // what the browser captures as the new page: rendered and scrolled
  void viewTransition.updateCallbackDone.then(() => {
    record.newPage = heading()
    record.scrollY = Math.round(window.scrollY)
  })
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
