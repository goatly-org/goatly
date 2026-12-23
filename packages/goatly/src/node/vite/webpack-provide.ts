import { isCSSRequest, transformWithOxc, type Plugin } from "vite"
import { reporter } from "../reporter"

/** Rolldown's `inject`: by name, the module to import it from and the export it is */
export type Inject = Record<string, [string, string]>

/** (the stages each run onCreateWebpackConfig: one warning for all) */
const warned = new Set<string>()

/**
 * The definitions of a webpack `ProvidePlugin` as Rolldown's `inject`. For a module name alone
 * (`"process/browser"`, `["jquery"]`) webpack provides the module's exports: its default import
 * here, which is `module.exports` for a CommonJS module, the usual kind for these polyfills (an
 * ES module gives its default export). `["buffer", "Buffer"]` is the module's export `Buffer`. A
 * longer path of properties has no Rolldown form: such a name is left out, with a warning.
 */
export function webpackProvideToInject(definitions: unknown): Inject {
  const inject: Inject = {}
  if (!definitions || typeof definitions !== "object") return inject
  for (const [name, value] of Object.entries(definitions)) {
    const request: unknown = typeof value === "string" ? [value] : value
    if (
      Array.isArray(request) &&
      (request.length === 1 || request.length === 2) &&
      request.every((part) => typeof part === "string")
    ) {
      inject[name] = [request[0], request[1] ?? "default"]
      continue
    }
    const message = `onCreateWebpackConfig: ignoring the ProvidePlugin definition of "${name}" (${JSON.stringify(value)}): goatly provides a module or one of its exports`
    if (!warned.has(message)) reporter.warn(message)
    warned.add(message)
  }
  return inject
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
/** a name's global: `process` of `process.env` */
const rootOf = (name: string) => name.split(".")[0]!

/**
 * webpack's `ProvidePlugin` from onCreateWebpackConfig: a module that uses one of the names as a
 * global imports it from its module, as with webpack. Bundles do it with Rolldown's `inject` (and
 * so do the dependencies that develop pre-bundles, see createViteConfig); in develop this plugin
 * transforms the modules that Vite serves.
 *
 * In SSR, the names of Node's globals (`process`, `Buffer`) stay Node's: the modules that sites
 * provide for them are browser polyfills (`process/browser` has no real `env` or `cwd()`).
 */
export function webpackProvidePlugin(inject: Inject): Plugin {
  const name = "goatly:webpack-provide"
  return {
    name,
    applyToEnvironment(environment) {
      const { config } = environment
      const own: Inject = {}
      for (const [key, value] of Object.entries(inject))
        if (config.consumer === "client" || !(rootOf(key) in globalThis)) own[key] = value
      const roots = [...new Set(Object.keys(own).map(rootOf))]
      if (roots.length === 0) return false
      if (config.isBundled)
        return {
          name,
          options(options) {
            options.transform = {
              ...options.transform,
              inject: { ...options.transform?.inject, ...own },
            }
          },
        }
      // The definitions under the names replace their expressions first, as in webpack and in
      // bundles (e.g. `process.env.GATSBY_X`): else they read the polyfill. Vite's dev client
      // would read them from a global, and replaces `process.env.NODE_ENV` after this plugin.
      const define: Record<string, string> = {}
      for (const [key, value] of Object.entries(config.define ?? {}))
        if (roots.includes(rootOf(key)))
          define[key] = typeof value === "string" ? value : JSON.stringify(value)
      if (roots.includes("process"))
        define["process.env.NODE_ENV"] ??= JSON.stringify(process.env.NODE_ENV || config.mode)
      return {
        name,
        transform: {
          filter: {
            // (Vite's own client)
            id: { exclude: /\/vite\/dist\/client\// },
            code: new RegExp(`(?<![\\w$])(?:${roots.map(escapeRe).join("|")})(?![\\w$])`),
          },
          async handler(code, id) {
            if (isCSSRequest(id)) return null
            const out = await transformWithOxc(code, id, {
              lang: "js",
              sourceType: "module",
              sourcemap: true,
              inject: own,
              define,
            })
            return { code: out.code, map: out.map }
          },
        },
      }
    },
  }
}
