import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { importModule } from "../loader/import-module"
import { notFoundPagePaths, resolveNotFoundEntries } from "../not-found-pages"
import { store } from "../redux"
import { reporter } from "../reporter"
import type { NormalizedConfig } from "../types"
import { withNotFoundRules } from "./not-found-rules"
import { createRoutes } from "./routes"
import type { AdaptContext, Adapter } from "./types"

/** the directories adapters keep between builds, relative to the site */
const CACHED_DIRECTORIES = [".cache", "public"]

/** the adapters picked by themselves on their host: Gatsby's (its adapters.js), and goatly's own */
const HOST_ADAPTERS = [
  {
    host: "Netlify",
    module: "gatsby-adapter-netlify",
    detected: () => !!process.env.NETLIFY || !!process.env.NETLIFY_LOCAL,
    adds: "to set up headers and redirects there, and to keep the cache between builds",
  },
  {
    // (Cloudflare detects "gatsby" in package.json, and keeps the cache for it without an adapter)
    host: "Cloudflare",
    module: "@goatly/adapter-cloudflare",
    // (Workers Builds, Pages)
    detected: () => !!process.env.WORKERS_CI || !!process.env.CF_PAGES,
    adds: "to set up headers, redirects, and client-only routes there",
  },
  {
    // (Vercel detects "gatsby" in package.json, and keeps the cache for it without an adapter)
    host: "Vercel",
    module: "@goatly/adapter-vercel",
    detected: () => !!process.env.VERCEL,
    adds: "to set up headers, redirects, and client-only routes there",
  },
]

/**
 * The adapter for the host the build runs on, when the site has it installed. Gatsby installs it
 * from npm during the build otherwise: goatly doesn't run code that the site's lockfile lacks.
 */
async function findHostAdapter(directory: string): Promise<Adapter | undefined> {
  const entry = HOST_ADAPTERS.find((a) => a.detected())
  if (!entry) return undefined
  let file: string
  try {
    file = createRequire(path.join(directory, "package.json")).resolve(entry.module)
  } catch {
    reporter.info(
      `This build runs on ${entry.host}. Add "${entry.module}" to your dependencies ${entry.adds}.`,
    )
    return undefined
  }
  let init: any = await importModule(file)
  // (CommonJS with an `exports.default`)
  for (let i = 0; i < 2 && typeof init !== "function"; i++) init = init?.default
  if (typeof init !== "function")
    reporter.panic(`"${entry.module}" has no adapter as its default export`)
  return init()
}

export interface AdapterRun {
  name: string
  /** names of plugins that do the adapter's work and must not run with it */
  disabledPlugins: string[]
  /** brings back `.cache` and `public` of the last build */
  restoreCache(): Promise<void>
  storeCache(): Promise<void>
  adapt(hashedFiles: Set<string>): Promise<void>
}

/** The adapter of a build: from gatsby-config, or the one for the host the build runs on. */
export async function startAdapter(
  directory: string,
  config: NormalizedConfig,
  prefixPaths: boolean,
): Promise<AdapterRun | undefined> {
  const adapter = config.adapter ?? (await findHostAdapter(directory))
  if (!adapter) return undefined
  const { name } = adapter
  reporter.info(`Using ${name} adapter`)

  const adapterConfig = (await adapter.config?.({ reporter })) ?? {}
  const { supports } = adapterConfig
  const unsupported: string[] = []
  if (supports?.pathPrefix === false && prefixPaths && config.pathPrefix)
    unsupported.push("pathPrefix is not supported.")
  if (supports?.trailingSlash && !supports.trailingSlash.includes(config.trailingSlash))
    unsupported.push(
      `trailingSlash option "${config.trailingSlash}". Supported: ${supports.trailingSlash.map((o) => `"${o}"`).join(", ")}`,
    )
  if (unsupported.length)
    reporter.warn(
      `Adapter "${name}" is not compatible with following settings:\n${unsupported.map((l) => ` - ${l}`).join("\n")}`,
    )
  if (adapterConfig.imageCDNUrlGeneratorModulePath || adapterConfig.fileCDNUrlGeneratorModulePath)
    reporter.warn(
      `The Image CDN of the "${name}" adapter is not used: goatly downloads and resizes images during the build.`,
    )

  return {
    name,
    disabledPlugins: adapterConfig.pluginsToDisable ?? [],
    async restoreCache() {
      if (!adapter.cache) return
      const activity = reporter.activityTimer(`${name}: restore cache`)
      activity.start()
      try {
        await adapter.cache.restore({ directories: CACHED_DIRECTORIES, reporter })
      } catch (e) {
        // (a part of it may be there: the build starts without a cache)
        reporter.warn(
          `The "${name}" adapter could not restore the cache, the build starts without it: ${(e as Error)?.message ?? e}`,
        )
        fs.rmSync(path.join(directory, ".cache"), { recursive: true, force: true })
      }
      activity.end()
    },
    async storeCache() {
      if (!adapter.cache) return
      const activity = reporter.activityTimer(`${name}: store cache`)
      activity.start()
      try {
        await adapter.cache.store({ directories: CACHED_DIRECTORIES, reporter })
      } catch (e) {
        reporter.warn(
          `The "${name}" adapter could not store the cache: ${(e as Error)?.message ?? e}`,
        )
      }
      activity.end()
    },
    async adapt(hashedFiles) {
      const activity = reporter.activityTimer(`${name}: adapt`)
      activity.start()
      let created: ReturnType<typeof createRoutes> | undefined
      const manifests = () => {
        const { pages, redirects, program } = store.getState()
        return (created ??= createRoutes({
          publicDir: program.publicDir,
          config,
          prefixPaths,
          pages: pages.values(),
          redirects,
          hashedFiles,
          notFoundPages: notFoundPagePaths(),
        }))
      }
      const context: AdaptContext = {
        get routesManifest() {
          const { routes } = manifests()
          if (name !== "gatsby-adapter-netlify") return routes
          const prefix = prefixPaths ? config.pathPrefix : ""
          return withNotFoundRules(routes, resolveNotFoundEntries(), prefix)
        },
        get headerRoutes() {
          return manifests().headerRoutes
        },
        get headerRules() {
          return manifests().headerRules
        },
        functionsManifest: [],
        remoteFileAllowedUrls: [],
        pathPrefix: config.pathPrefix,
        trailingSlash: config.trailingSlash,
        reporter,
      }
      try {
        await adapter.adapt(context)
      } catch (e) {
        reporter.panic(`The "${name}" adapter failed to prepare the build for its host`, e as Error)
      }
      activity.end()
    },
  }
}
