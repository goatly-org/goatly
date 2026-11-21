declare const __PATH_PREFIX__: string
declare const __BASE_PATH__: string
declare const __ASSET_PREFIX__: string
declare const __TRAILING_SLASH__: "always" | "never" | "ignore"
/** the build's SSR bundle renders on the fast path (see getDefines in node/vite/config.ts) */
declare const __LITTLE_GATSBY_SSR_FAST_PATH__: boolean | undefined

declare module "virtual:little-gatsby/async-requires" {
  export const components: Record<string, () => Promise<any>>
}
declare module "virtual:little-gatsby/browser-plugins" {
  const plugins: Array<{
    name: string
    plugin: Record<string, any>
    options: Record<string, unknown>
  }>
  export default plugins
}
declare module "virtual:little-gatsby/ssr-plugins" {
  const plugins: Array<{
    name: string
    plugin: Record<string, any>
    options: Record<string, unknown>
  }>
  export default plugins
}
declare module "virtual:little-gatsby/html" {
  const Html: any
  export default Html
}
declare module "virtual:little-gatsby/match-paths" {
  const matchPaths: Array<{ path: string; matchPath: string }>
  export default matchPaths
}
declare module "virtual:little-gatsby/not-found-pages" {
  const notFoundPages: Array<import("./not-found").NotFoundEntry>
  export default notFoundPages
}
declare module "virtual:little-gatsby/redirects" {
  const redirects: Array<{
    fromPath: string
    toPath: string
    ignoreCase?: boolean
    redirectInBrowser?: boolean
    [k: string]: unknown
  }>
  export default redirects
}
declare module "virtual:little-gatsby/runtime-config" {
  const config: {
    buildHash: string
    dev: boolean
    devSSR: boolean
  }
  export default config
}
declare module "virtual:little-gatsby/renderer" {
  export const headMode: import("./renderers/types").HeadMode
  export const escapeRawText: import("./renderers/types").RendererShared["escapeRawText"]
}
declare module "virtual:little-gatsby/renderer-server" {
  type Server = import("./renderers/types").RendererServer
  export const renderBody: Server["renderBody"]
  /** optional: may be missing (read it from a copy of the namespace, see ssr.tsx) */
  export const renderBodySync: Server["renderBodySync"]
  export const splitBody: Server["splitBody"]
  export const renderHead: Server["renderHead"]
  export const renderDocument: Server["renderDocument"]
}
declare module "virtual:little-gatsby/renderer-client" {
  export const mount: import("./renderers/types").RendererClient["mount"]
}
