import type { GatsbyBrowser } from "gatsby"
import Layout from "./src/components/layout"
import "./src/styles/global.css"

export const wrapPageElement: GatsbyBrowser["wrapPageElement"] = ({ element, props }) => (
  <Layout location={props.location}>{element}</Layout>
)

export const onRouteUpdate: GatsbyBrowser["onRouteUpdate"] = ({ location, prevLocation }) => {
  ;(window as any).__routeUpdates = ((window as any).__routeUpdates ?? 0) + 1
  if (prevLocation)
    console.info(`[example] navigated from ${prevLocation.pathname} to ${location.pathname}`)
}
