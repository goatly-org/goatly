declare const __PATH_PREFIX__: string
declare const __BASE_PATH__: string
declare const __ASSET_PREFIX__: string
declare const __TRAILING_SLASH__: "always" | "never" | "ignore"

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
    /** source of Partytown's `resolveUrl` (proxied third-party scripts) */
    partytownResolveUrl?: string
  }
  export default config
}
