import type { GatsbyBrowser } from "gatsby"
import { PageWrapper, RootWrapper } from "./src/wrappers"
import "./src/global.css"

export const wrapRootElement: GatsbyBrowser["wrapRootElement"] = ({ element }) => (
  <RootWrapper>{element}</RootWrapper>
)

export const wrapPageElement: GatsbyBrowser["wrapPageElement"] = ({ element, props }) => (
  <PageWrapper path={props.location.pathname}>{element}</PageWrapper>
)

export const onClientEntry: GatsbyBrowser["onClientEntry"] = () => {
  ;(window as any).__clientEntry = true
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
