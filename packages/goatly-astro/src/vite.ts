/**
 * The Vite plugin for Astro's own pipeline (its pages and islands; goatly's pages are bundled by
 * goatly's Vite): components written for Gatsby work in Astro pages.
 *
 * - `gatsby`, `gatsby-link`, `gatsby-script` and `@reach/router` resolve to the island runtime,
 *   which is goatly's browser runtime without its app (`runtime/gatsby.tsx`),
 * - the site's sources are compiled as goatly compiles them (`host.transformSource`): JSX in `.js`
 *   files, and `useStaticQuery(graphql\`…\`)`, whose query runs in goatly's data layer and whose
 *   result is a module.
 */
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { Plugin, ViteDevServer } from "vite"
import { loadCore, type Core, type CoreInstallation } from "./core"
import { slash } from "./paths"

/** the directory of this package's runtime modules (`dist/runtime`, or `src/runtime` in tests) */
export const runtimeDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "runtime")
const runtimeModule = (name: string) => slash(path.join(runtimeDir, `${name}.js`))

/** the modules that compiled static queries import their results from, in Astro's pipeline */
const STATIC_QUERY_PREFIX = "virtual:goatly-astro/static-query/"

export interface BridgePluginContext {
  root: string
  installation: CoreInstallation
  /** Astro's `base` without a trailing slash ("" for "/") */
  base: string
  trailingSlash: "always" | "never" | "ignore"
  /** resolves to goatly once its data layer can be queried */
  ready(): Promise<Core>
}

export interface BridgePlugin {
  plugin: Plugin
  /**
   * dev, after goatly's data changed: Astro's pages follow it. The results of static queries are
   * modules, and what a page's frontmatter queried is in its HTML, so the browser loads the page
   * again. (goatly's own pages are updated in place by goatly's dev server.)
   */
  reloadPages(): void
}

export function bridgeVitePlugin(ctx: BridgePluginContext): BridgePlugin {
  const coreRuntime = slash(ctx.installation.runtimeDir)
  const ownRuntime = `${slash(runtimeDir)}/`
  /** static queries of modules goatly did not extract (outside the site's `src/`): hash → text */
  const queryTexts = new Map<string, string>()
  /** the result module of each static query, by its hash: built once for all of Vite's environments */
  const queryModules = new Map<string, Promise<string>>()
  /** Astro's dev server (not the short-lived ones it loads the content config with) */
  const servers = new Set<ViteDevServer>()
  let isServe = false

  async function staticQueryModule(hash: string): Promise<string> {
    const core = await ctx.ready()
    const result = await core.host.runStaticQuery(hash, queryTexts.get(hash))
    if (result.errors?.length)
      throw new Error(
        `Error in static query ${hash}:\n${result.errors.map((e) => e.message).join("\n")}`,
      )
    return `export default { hash: ${JSON.stringify(hash)}, data: ${JSON.stringify(result.data ?? null)} }\n`
  }

  const plugin: Plugin = {
    name: "@goatly/astro",
    enforce: "pre",
    async config(_config, env) {
      isServe = env.command === "serve"
      // the globals goatly's runtime modules and the site's code read, with the site's `.env` files
      // loaded as goatly loads them
      const { host } = await loadCore(ctx.installation)
      await host.loadEnv(ctx.root, isServe ? "develop" : "build")
      return {
        define: host.defines({
          pathPrefix: ctx.base,
          basePath: ctx.base,
          assetPrefix: "",
          trailingSlash: ctx.trailingSlash,
          // (no page loader on Astro's pages: links prefetch nothing; see Astro's own `prefetch`)
          prefetch: false,
          hosted: true,
          stage: isServe ? "develop" : "build-javascript",
        }),
        resolve: {
          alias: [
            { find: /^(?:gatsby|goatly|gatsby-script)$/, replacement: runtimeModule("gatsby") },
            { find: /^gatsby-link$/, replacement: runtimeModule("gatsby-link") },
            {
              find: /^(?:@reach\/router|@gatsbyjs\/reach-router|goatly\/router)$/,
              replacement: runtimeModule("router"),
            },
            // goatly's runtime modules, whatever name the site installed goatly under (the
            // runtime modules of this package import them)
            {
              find: /^(?:goatly|gatsby)\/runtime\/(.+?)(?:\.js)?$/,
              replacement: `${coreRuntime}/$1.js`,
            },
          ],
          // one React for Astro's islands, goatly's runtime and this package's
          dedupe: ["react", "react-dom"],
        },
        ssr: {
          // bundled (not loaded by Node): they import goatly's runtime through the aliases above
          noExternal: ["@goatly/astro"],
        },
      }
    },
    configureServer(server) {
      if (server.httpServer) servers.add(server)
    },
    resolveId(id) {
      return id.startsWith(STATIC_QUERY_PREFIX) ? `\0${id}` : null
    },
    load(id) {
      if (!id.startsWith(`\0${STATIC_QUERY_PREFIX}`)) return null
      const hash = id.slice(STATIC_QUERY_PREFIX.length + 1)
      let module = queryModules.get(hash)
      if (!module) {
        module = staticQueryModule(hash)
        queryModules.set(hash, module)
        // (not kept: the query runs again once the module is asked for again)
        module.catch(() => queryModules.delete(hash))
      }
      return module
    },
    transform: {
      filter: { id: /\.(m|c)?[jt]sx?(\?.*)?$/ },
      async handler(code, id) {
        if (id.startsWith("\0")) return null
        const file = slash(id.split("?")[0]!)
        // (this package's runtime modules are compiled already, also when linked into a workspace)
        if (file.startsWith(ownRuntime)) return null
        // only a module with a `graphql` document, or a .js file that may have JSX, has something
        // for goatly to compile
        if (!code.includes("graphql") && !(/\.(m|c)?js$/.test(file) && code.includes("<")))
          return null
        const { host } = await ctx.ready()
        const compiled = await host.transformSource(code, id, {
          modulePrefix: STATIC_QUERY_PREFIX,
          dev: isServe,
          client: (this as any).environment?.config?.consumer !== "server",
        })
        if (!compiled) return null
        for (const query of compiled.staticQueries) queryTexts.set(query.hash, query.text)
        return { code: compiled.code, map: compiled.map }
      },
    },
  }

  return {
    plugin,
    reloadPages() {
      queryModules.clear()
      for (const server of servers) {
        try {
          for (const environment of Object.values(server.environments)) {
            for (const module of environment.moduleGraph.idToModuleMap.values())
              if (module.id?.startsWith(`\0${STATIC_QUERY_PREFIX}`))
                environment.moduleGraph.invalidateModule(module)
          }
          server.environments.client.hot.send({ type: "full-reload", path: "*" })
        } catch {
          // (a server that was closed meanwhile)
          servers.delete(server)
        }
      }
    },
  }
}
