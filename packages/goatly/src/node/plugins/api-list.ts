import apis from "../../compat-apis.json" with { type: "json" }

export const NODE_APIS = Object.keys(apis.node).concat([
  // aliases & deprecated names still supported by Gatsby
  "unstable_shouldOnCreateNode",
  "unstable_onPluginInit",
  "loadNodeContent",
  // goatly specific
  "onCreateViteConfig",
])
export const BROWSER_APIS = Object.keys(apis.browser).concat([
  // goatly specific
  "onViewTransition",
])
export const SSR_APIS = Object.keys(apis.ssr)
