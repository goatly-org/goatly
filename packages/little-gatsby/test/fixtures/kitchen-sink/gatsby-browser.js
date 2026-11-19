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
