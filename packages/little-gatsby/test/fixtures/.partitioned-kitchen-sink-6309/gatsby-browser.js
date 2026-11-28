require("./src/global.css")

exports.onClientEntry = () => {
  window.__clientEntry = true
}

exports.onInitialClientRender = () => {
  window.__initialClientRender = true
}

// e2e: records the calls; the decision comes from sessionStorage (it survives reloads), the
// default behaviour without one
exports.shouldUpdateScroll = ({ prevRouterProps, routerProps }) => {
  window.__ksScrollCalls = (window.__ksScrollCalls || []).concat({
    to: routerProps.location.pathname + routerProps.location.hash,
    from: prevRouterProps ? prevRouterProps.location.pathname : null,
  })
  const decision = window.sessionStorage.getItem("ks-scroll-decision")
  return decision === null ? undefined : JSON.parse(decision)
}

// e2e: records the calls (also the first page's, without a previous location)
const recordRouteUpdate =
  (api) =>
  ({ location, prevLocation }) => {
    window.__ksRouteUpdates = (window.__ksRouteUpdates || []).concat({
      api,
      to: location.pathname,
      from: prevLocation ? prevLocation.pathname : null,
      initialRendered: !!window.__initialClientRender,
    })
  }
exports.onPreRouteUpdate = recordRouteUpdate("onPreRouteUpdate")
exports.onRouteUpdate = recordRouteUpdate("onRouteUpdate")
