// goatly's runtime modules (`goatly/runtime/*`, bundled by Vite through an alias: whatever name
// the site installed goatly under)

declare module "goatly/runtime/link" {
  export const Link: any
  export const LinkProvider: any
  export const useLink: any
  export const useLinkConfig: any
  export const navigate: (
    to: string | number,
    options?: { state?: unknown; replace?: boolean },
  ) => void
  export const withPrefix: (path: string, prefix?: string) => string
  export const withAssetPrefix: (path: string) => string
  export const parsePath: (path?: string) => { pathname: string; search: string; hash: string }
}
declare module "goatly/runtime/static-query" {
  export const graphql: any
  export const useStaticQuery: any
  export const StaticQuery: any
  export const StaticQueryContext: any
}
declare module "goatly/runtime/script" {
  export const Script: any
  export const ScriptStrategy: any
  export const scriptCache: any
  export const scriptCallbackCache: any
  export const collectedScriptsByPage: any
}
declare module "goatly/runtime/slice" {
  export const Slice: any
}
declare module "goatly/runtime/scroll" {
  export const useScrollRestoration: any
}
declare module "goatly/runtime/head-tags" {
  export const HtmlAttributes: any
  export const BodyAttributes: any
}
declare module "goatly/runtime/router/index" {
  export interface HistoryLocation {
    pathname: string
    search: string
    hash: string
    href: string
    origin: string
    protocol: string
    host: string
    hostname: string
    port: string
    state: any
    key: string
  }
  export type NavigateFn = (
    to: string | number,
    options?: { state?: unknown; replace?: boolean },
  ) => Promise<void>
  export function getLocation(source: {
    location: {
      pathname: string
      search: string
      hash: string
      href?: string
      origin?: string
      protocol?: string
      host?: string
      hostname?: string
      port?: string
    }
    history: { state: any }
  }): HistoryLocation
  export function setAmbientLocation(fn: (() => HistoryLocation | undefined) | undefined): void
  export function setNavigateImplementation(fn: NavigateFn): void
}
declare module "astro:transitions/client" {
  export function navigate(
    href: string,
    options?: { history?: "auto" | "push" | "replace"; state?: unknown },
  ): Promise<void>
}
