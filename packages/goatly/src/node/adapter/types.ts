/** Gatsby's adapter contract, as far as goatly uses it (documented in types/index.d.ts) */

import type { Reporter } from "../reporter"
import type { TrailingSlash } from "../utils/paths"

export type Headers = Array<{ key: string; value: string }>

export interface HeaderRule {
  source: string
  headers: Headers
}

interface StaticRoute {
  type: "static"
  path: string
  filePath: string
  headers: Headers
}

interface RedirectRoute {
  type: "redirect"
  path: string
  toPath: string
  status: number
  ignoreCase: boolean
  headers: Headers
  [key: string]: unknown
}

export type Route = StaticRoute | RedirectRoute
export type HeaderRoute = { path: string; headers: Headers }

interface AdapterContext {
  reporter: Reporter
}

export interface AdaptContext extends AdapterContext {
  readonly routesManifest: Route[]
  readonly headerRoutes: HeaderRoute[]
  readonly headerRules: HeaderRule[]
  /** always empty: goatly has no server rendering and no Gatsby Functions */
  functionsManifest: never[]
  pathPrefix: string
  trailingSlash: TrailingSlash
  /** always empty: goatly has no Image CDN */
  remoteFileAllowedUrls: never[]
}

interface AdapterConfig {
  supports?: { pathPrefix?: boolean; trailingSlash?: TrailingSlash[] }
  pluginsToDisable?: string[]
  imageCDNUrlGeneratorModulePath?: string
  fileCDNUrlGeneratorModulePath?: string
}

export interface Adapter {
  name: string
  cache?: {
    restore(
      context: AdapterContext & { directories: string[] },
    ): Promise<boolean | void> | boolean | void
    store(context: AdapterContext & { directories: string[] }): Promise<void> | void
  }
  adapt(context: AdaptContext): Promise<void> | void
  config?(context: AdapterContext): Promise<AdapterConfig> | AdapterConfig
}
