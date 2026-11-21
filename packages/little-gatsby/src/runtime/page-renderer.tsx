import { createElement, useContext } from "react"
import { wrapElement } from "./api-runner"
import { ApiRunnerContext } from "./app"
import { loader, grabMatchParams } from "./loader"
import { LocationContext, navigate } from "./router"
import { API_wrapPageElement } from "./build-flags"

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
  const element = createElement(resources.component, pageProps)
  return runner && API_wrapPageElement
    ? wrapElement(runner, "wrapPageElement", element, { props: pageProps })
    : element
}
