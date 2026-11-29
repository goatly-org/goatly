// Marks for browser-bench.mjs: when the first page is hydrated and when a client-side navigation
// has rendered the next page.
export const onInitialClientRender = () => performance.mark("goatly:initial-render")
export const onRouteUpdate = () => performance.mark("goatly:route-update")
