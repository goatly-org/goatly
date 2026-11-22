import { createElement, useContext } from "react"
import { ApiRunnerContext, wrapElement } from "./api-runner"
import { loader, grabMatchParams } from "./loader"
import { LocationContext, navigate } from "./router"

/**
 * Gatsby's public `PageRenderer`: renders the page for a given location (e.g. behind a modal).
 * The page must already be loaded (it usually is: it is the current or previous page).
 */
export function PageRenderer(props: { location?: any; [key: string]: unknown }) {
  const ctx = useContext(LocationContext)
  const runner = useContext(ApiRunnerContext)
  const location = props.location ?? ctx.location
  const resources = loader.loadPageSync(location.pathname + (location.search ?? ""))
  if (!resources) return null
  const params = {
    ...grabMatchParams(location.pathname, resources.page.matchPath),
    ...resources.json.pageContext?.__params,
  }
  const pageProps = {
    ...props,
    location,
    navigate,
    pageResources: resources,
    ...resources.json,
    params,
    path: resources.page.matchPath || resources.page.path,
  }
  // (keyed like the app's page element: another page of the same component mounts anew)
  const element = createElement(resources.component, { ...pageProps, key: pageProps.path })
  return runner ? wrapElement(runner, "wrapPageElement", element, { props: pageProps }) : element
}
