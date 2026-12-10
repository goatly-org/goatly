import type { GatsbyBrowser } from "gatsby"
import { PageWrapper, RootWrapper } from "./src/wrappers"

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
  ;((window as any).__order ??= []).push("onInitialClientRender")
}

export const onRouteUpdate: GatsbyBrowser["onRouteUpdate"] = () => {
  const w = window as any
  ;(w.__order ??= []).push("onRouteUpdate")
  w.__routeUpdates = (w.__routeUpdates ?? 0) + 1
  // the Head of the new page is in <head> before onRouteUpdate runs
  w.__titleAtRouteUpdate = document.title
}
