declare const __PATH_PREFIX__: string
declare const __BASE_PATH__: string
declare const __ASSET_PREFIX__: string
declare const __TRAILING_SLASH__: "always" | "never" | "ignore"
declare const __PREFETCH__: "viewport" | "intent" | false
declare const __VIEW_TRANSITIONS__: boolean

/** Vite's hot update API: only in develop */
interface ImportMeta {
  readonly hot?: import("vite/types/hot.js").ViteHotContext
}

declare module "virtual:goatly/async-requires" {
  export const components: Record<string, () => Promise<any>>
}
declare module "virtual:goatly/browser-plugins" {
  const plugins: Array<{
    name: string
    plugin: Record<string, any>
    options: Record<string, unknown>
  }>
  export default plugins
}
declare module "virtual:goatly/ssr-plugins" {
  const plugins: Array<{
    name: string
    plugin: Record<string, any>
    options: Record<string, unknown>
  }>
  export default plugins
}
declare module "virtual:goatly/html" {
  const Html: any
  export default Html
}
declare module "virtual:goatly/match-paths" {
  const matchPaths: import("./match-paths").MatchPathTable
  export default matchPaths
}
declare module "virtual:goatly/not-found-pages" {
  const notFoundPages: Array<import("./not-found").NotFoundEntry>
  export default notFoundPages
}
declare module "virtual:goatly/redirects" {
  const redirects: Array<{
    fromPath: string
    toPath: string
    ignoreCase?: boolean
    redirectInBrowser?: boolean
    [k: string]: unknown
  }>
  export default redirects
}
declare module "virtual:goatly/runtime-config" {
  const config: {
    buildHash: string
    dev: boolean
    devSSR: boolean
  }
  export default config
}
declare module "virtual:goatly/renderer" {
  export const headMode: import("./renderers/types").HeadMode
  export const escapeRawText: import("./renderers/types").RendererShared["escapeRawText"]
}
declare module "virtual:goatly/renderer-server" {
  type Server = import("./renderers/types").RendererServer
  export const renderBody: Server["renderBody"]
  export const splitBody: Server["splitBody"]
  export const renderHead: Server["renderHead"]
  export const renderDocument: Server["renderDocument"]
}
declare module "virtual:goatly/renderer-client" {
  export const mount: import("./renderers/types").RendererClient["mount"]
}
