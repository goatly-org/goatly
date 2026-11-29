/**
 * The Vite plugin for Astro's own pipeline (its pages and islands; goatly's pages are bundled by
 * goatly's Vite): components written for Gatsby work in Astro pages.
 *
 * - `gatsby`, `gatsby-link`, `gatsby-script` and `@reach/router` resolve to the island runtime,
 *   which is goatly's browser runtime without its app (`runtime/gatsby.tsx`),
 * - `useStaticQuery(graphql\`…\`)` is compiled like goatly compiles it: the query runs in goatly's
 *   data layer and its result is a module,
 * - JSX in `.js` files is compiled, as in Gatsby.
 */
import path from "node:path"
import { fileURLToPath } from "node:url"
import { loadEnv, transformWithOxc, type Plugin, type ViteDevServer } from "vite"
import type { Core, CoreInstallation } from "./core"

/** the directory of this package's runtime modules (`dist/runtime`, or `src/runtime` in tests) */
export const runtimeDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "runtime")
const runtimeModule = (name: string) => slash(path.join(runtimeDir, `${name}.js`))

function slash(file: string) {
  return file.split(path.sep).join("/")
}

/** (roughly) whether a .js file contains JSX */
const JSX_RE = /<\/?[A-Za-z]|<>/

export interface BridgePluginContext {
  root: string
  installation: CoreInstallation
  /** Astro's `base` without a trailing slash ("" for "/") */
  base: string
  trailingSlash: "always" | "never" | "ignore"
  /** resolves to goatly once its data layer can be queried */
  ready(): Promise<Core>
  /** dev: calls `listener` after goatly's data changed and what reads it was updated */
  onDataUpdate(listener: () => void): () => void
}

/** Values the runtime modules read, like the ones goatly defines for its own bundles. */
export function runtimeDefines(
  ctx: Pick<BridgePluginContext, "base" | "trailingSlash" | "root">,
  mode: string,
): Record<string, string> {
  const defines: Record<string, string> = {
    __PATH_PREFIX__: JSON.stringify(ctx.base),
    __BASE_PATH__: JSON.stringify(ctx.base),
    __ASSET_PREFIX__: JSON.stringify(""),
    __TRAILING_SLASH__: JSON.stringify(ctx.trailingSlash),
    // (no page loader on Astro's pages: links prefetch nothing; see Astro's own `prefetch`)
    __PREFETCH__: "false",
    __HOSTED__: "true",
    "process.env.GATSBY_SLICES": "false",
  }
  // like Gatsby: GATSBY_* variables of the environment and of the .env files are what browser code
  // can read
  const env = { ...loadEnv(mode, ctx.root, "GATSBY_"), ...process.env }
  for (const [key, value] of Object.entries(env))
    if (key.startsWith("GATSBY_") && value !== undefined)
      defines[`process.env.${key}`] = JSON.stringify(value)
  return defines
}

export function bridgeVitePlugin(ctx: BridgePluginContext): Plugin {
  const coreRuntime = slash(ctx.installation.runtimeDir)
  const ownRuntime = slash(runtimeDir)
  /** static queries of modules goatly did not extract (outside the site's `src/`): hash → text */
  const queryTexts = new Map<string, string>()
  /** `host.STATIC_QUERY_MODULE_PREFIX`: the modules the compiled static queries import */
  let staticQueryPrefix = "virtual:goatly/static-query/"
  let isServe = false
  /** the Vite dev servers this plugin is part of (Astro also creates short-lived ones) */
  const servers = new Set<ViteDevServer>()
  let subscribed = false

  const isSiteSource = (file: string) =>
    !file.includes("/node_modules/") &&
    !file.startsWith(`${coreRuntime}/`) &&
    !file.startsWith(`${ownRuntime}/`)

  return {
    name: "@goatly/astro",
    enforce: "pre",
    config(_config, env) {
      return {
        define: runtimeDefines(ctx, env.mode),
        resolve: {
          alias: [
            { find: /^gatsby$/, replacement: runtimeModule("gatsby") },
            { find: /^gatsby-link$/, replacement: runtimeModule("gatsby-link") },
            { find: /^gatsby-script$/, replacement: runtimeModule("gatsby") },
            { find: /^@reach\/router$/, replacement: runtimeModule("router") },
            { find: /^@gatsbyjs\/reach-router$/, replacement: runtimeModule("router") },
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
    configResolved(config) {
      isServe = config.command === "serve"
    },
    configureServer(server) {
      // Astro's pages follow goatly's data: the results of static queries are modules, and what
      // a page's frontmatter queried is in its HTML – the browser loads the page again. (goatly's
      // own pages are updated in place by goatly's dev server.)
      servers.add(server)
      if (subscribed) return
      subscribed = true
      ctx.onDataUpdate(() => {
        for (const current of servers) {
          try {
            for (const environment of Object.values(current.environments)) {
              for (const mod of environment.moduleGraph.idToModuleMap.values())
                if (mod.id?.startsWith(`\0${staticQueryPrefix}`))
                  environment.moduleGraph.invalidateModule(mod)
            }
            current.environments.client.hot.send({ type: "full-reload", path: "*" })
          } catch {
            // (a server that was closed meanwhile)
            servers.delete(current)
          }
        }
      })
    },
    resolveId(id) {
      return id.startsWith(staticQueryPrefix) ? `\0${id}` : null
    },
    async load(id) {
      if (!id.startsWith(`\0${staticQueryPrefix}`)) return null
      const core = await ctx.ready()
      const hash = id.slice(staticQueryPrefix.length + 1)
      const result = await core.host.runStaticQuery(hash, queryTexts.get(hash))
      if (result.errors?.length)
        this.error(
          `Error in static query ${hash}:\n${result.errors.map((e) => e.message).join("\n")}`,
        )
      return `export default { hash: ${JSON.stringify(hash)}, data: ${JSON.stringify(result.data ?? null)} }\n`
    },
    transform: {
      filter: { id: /\.(m|c)?[jt]sx?(\?.*)?$/ },
      async handler(code, id) {
        if (id.startsWith("\0")) return null
        const file = slash(id.split("?")[0]!)
        if (!isSiteSource(file)) return null
        let result: { code: string; map?: any } | null = null
        // `graphql` tags and calls of "gatsby" (not `graphql()` of @goatly/astro/data: goatly
        // only compiles documents of the `graphql` imported from "gatsby")
        if (code.includes("graphql") && /["']gatsby["']/.test(code)) {
          const core = await ctx.ready()
          staticQueryPrefix = core.host.STATIC_QUERY_MODULE_PREFIX
          const compiled = core.host.transformGraphQL(code, id)
          if (compiled) {
            for (const query of compiled.staticQueries) queryTexts.set(query.hash, query.text)
            code = compiled.code
            result = { code, map: compiled.map }
          }
        }
        // Gatsby sites commonly use JSX in .js files (Vite only parses JSX in .jsx/.tsx)
        if (/\.(m|c)?js$/.test(file) && JSX_RE.test(code)) {
          const isClient = (this as any).environment?.config?.consumer !== "server"
          try {
            const out = await transformWithOxc(code, file, {
              lang: "jsx",
              sourcemap: true,
              jsx: {
                runtime: "automatic",
                development: isServe,
                refresh: isServe && isClient ? {} : undefined,
              },
            } as any)
            result = { code: out.code, map: out.map }
          } catch (error) {
            // not JSX after all (e.g. `a <b` in plain JavaScript) – unless the tags were compiled
            if (!result) return null
            throw error
          }
        }
        return result
      },
    },
  }
}
