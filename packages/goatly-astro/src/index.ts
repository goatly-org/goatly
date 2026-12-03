/**
 * `@goatly/astro`: runs a goatly (Gatsby-compatible) site inside Astro, to migrate it page by page.
 *
 * Astro is the host: `astro dev` and `astro build` are the site's commands. Astro answers the URLs
 * it has routes for; goatly serves (dev) and builds (build) every other page of the Gatsby site,
 * with its own Vite pipeline, plugins and browser runtime, unchanged. Three bridges cross between
 * the two:
 *
 * - pages: one dev server, one output directory, and links that cross from one to the other
 *   (`routes.ts`, `merge.ts`),
 * - data: goatly's GraphQL data layer in Astro pages and content collections (`data.ts`,
 *   `loader.ts`),
 * - components: React components written for Gatsby (`import … from "gatsby"`) in Astro pages
 *   (`vite.ts`, `runtime/`).
 */
import fs from "node:fs"
import type { IncomingMessage, Server, ServerResponse } from "node:http"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { AstroIntegration, AstroIntegrationLogger } from "astro"
import type { DevServer } from "goatly/node"
import { registerBridge, type Bridge } from "./bridge"
import { findCore, loadCore, type Core, type CoreInstallation } from "./core"
import { mergeOutput } from "./merge"
import { AstroRoutes, wantsGoatlyNotFound } from "./routes"
import { bridgeVitePlugin, runtimeDir } from "./vite"

export interface GoatlyOptions {
  /**
   * Path under which goatly's own Vite dev server serves its modules and HMR socket in `astro dev`
   * (default: "/__goatly/"). Astro's dev server keeps `/`.
   */
  devBase?: string
  /** verbose output of goatly (like `gatsby build --verbose`) */
  verbose?: boolean
}

type Command = "dev" | "build" | "preview" | "sync"

/** goatly in this process: its data layer exists once, whatever Astro restarts */
interface Session {
  root: string
  installation: CoreInstallation
  command: Command
  logger: AstroIntegrationLogger
  options: GoatlyOptions
  /** Astro's `base` without a trailing slash ("" for "/") */
  base: string
  routes: AstroRoutes
  /** goatly once its data layer can be queried (its build ran, or its dev server started) */
  started?: Promise<Core>
  /** dev: what a `ready()` that came before the dev server waits for */
  pending?: PromiseWithResolvers<Core>
  dev?: DevServer
  /** dev: called when goatly's data changed (content collections load again) */
  dataListeners: Set<() => void | Promise<void>>
  /** dev: called once the data listeners are done (Astro's pages load again, see `vite.ts`) */
  reloadPages?: () => void
}

const sessions = new Map<string, Session>()

const samePath = (a: string, b: string) => path.resolve(a) === path.resolve(b)

/** files of a directory that goatly's page creator, or Astro as endpoints, would take for pages */
function hasScriptFiles(dir: string): boolean {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return false
  }
  return entries.some((entry) =>
    entry.isDirectory()
      ? entry.name !== "node_modules" && hasScriptFiles(path.join(dir, entry.name))
      : !entry.name.startsWith("_") && /\.(m|c)?[jt]sx?$/.test(entry.name),
  )
}

/** Starts goatly for a command without a dev server: its build, or (sync) only its data layer. */
function startWithoutServer(session: Session): Promise<Core> {
  session.started ??= (async () => {
    const core = await loadCore(session.installation)
    const { root, options } = session
    if (session.command === "build") {
      // like `gatsby build --prefix-paths` when Astro has a base (it has to be the pathPrefix)
      await core.build({
        directory: root,
        hosted: true,
        prefixPaths: session.base !== "",
        verbose: options.verbose,
      })
      checkSite(session, core)
    } else {
      // `astro sync`: content collections may read the data layer
      await core.bootstrap({ directory: root, command: "build" })
    }
    return core
  })()
  return session.started
}

/** dev: goatly's data layer is ready once its dev server started (`astro:server:setup`) */
function ready(session: Session): Promise<Core> {
  if (session.started) return session.started
  if (session.command !== "dev") return startWithoutServer(session)
  return (session.pending ??= Promise.withResolvers<Core>()).promise
}

/** What cannot work: the site's settings that have to agree with Astro's. */
function checkSite(session: Session, core: Core) {
  const site = core.host.getSite()
  const prefix = site.prefixPaths ? site.pathPrefix : ""
  if (prefix !== session.base)
    session.logger.warn(
      `Astro's base is "${session.base || "/"}" but the Gatsby site's pathPrefix is "${site.pathPrefix || "/"}": ` +
        "the links and assets of goatly's pages will not match Astro's. Set both to the same value.",
    )
}

function createBridge(session: Session): Bridge {
  return {
    async query(query, variables) {
      const core = await ready(session)
      return core.host.runQuery(query, variables)
    },
    onDataUpdate(listener) {
      session.dataListeners.add(listener)
      return () => session.dataListeners.delete(listener)
    },
  }
}

/** `/a/b` of a request URL, decoded; undefined for a malformed one */
function pathnameOf(url: string): string | undefined {
  try {
    return decodeURIComponent(url.split("?")[0]!.split("#")[0]!)
  } catch {
    return undefined
  }
}

/** The dev server: who answers a request (the rules are in `routes.ts`). */
function createDevMiddleware(session: Session) {
  return (req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) => {
    const dev = session.dev
    const pathname = pathnameOf(req.url ?? "/")
    // Astro's: a route without parameters answers the URL, whatever goatly has for it
    if (!dev || pathname === undefined || session.routes.hasStaticRoute(pathname)) return next()
    // goatly's, when it has something for it: a page, its data, the site's dev middleware, a file
    // in public/, a module of its Vite dev server
    dev.handle(req, res, (err) => {
      // Astro's – except an unknown URL that the Gatsby site's 404 page answers
      const request = {
        method: req.method ?? "GET",
        pathname,
        accept: String(req.headers.accept ?? ""),
      }
      if (err || !wantsGoatlyNotFound(request, session.routes)) return next(err)
      dev.renderNotFound(req, res, next)
    })
  }
}

async function startDev(session: Session, httpServer: Server) {
  const start = (async () => {
    const core = await loadCore(session.installation)
    const dev = await core.develop({
      directory: session.root,
      verbose: session.options.verbose,
      embedded: {
        base: session.options.devBase,
        server: httpServer,
        // (a page both have: its data is the marker that makes `<Link>` load Astro's document)
        isHostPage: (pathname) => session.routes.hasStaticRoute(pathname),
      },
    })
    session.dev = dev
    dev.onDataUpdate(() => {
      // first what reads the data (content collections), then the pages that show it
      void Promise.allSettled([...session.dataListeners].map(async (listener) => listener())).then(
        () => session.reloadPages?.(),
      )
    })
    return core
  })()
  session.started = start
  session.pending?.resolve(start)
  session.pending = undefined
  await start
}

async function stopDev(session: Session) {
  const dev = session.dev
  session.dev = undefined
  session.started = undefined
  // (persists the nodes and plugin caches of the session, like `gatsby develop` when it stops)
  await dev?.close()
}

/**
 * The Astro integration. In `astro.config`:
 *
 * ```js
 * import { defineConfig } from "astro/config"
 * import react from "@astrojs/react"
 * import goatly from "@goatly/astro"
 *
 * export default defineConfig({
 *   srcDir: "./astro", // Astro's own source directory: `src/` stays the Gatsby site's
 *   integrations: [react(), goatly()],
 * })
 * ```
 */
export default function goatly(options: GoatlyOptions = {}): AstroIntegration {
  let session: Session | undefined

  return {
    name: "@goatly/astro",
    hooks: {
      "astro:config:setup": ({ config, command, updateConfig, addMiddleware, logger }) => {
        const root = fileURLToPath(config.root)
        const installation = findCore(root)
        const base = config.base.replace(/\/+$/, "")
        // (the same session after a restart of Astro's dev server; its content collections
        // subscribe again, the ones of the server that is gone are not called any more)
        const current: Session = Object.assign(
          sessions.get(root) ?? { root, routes: new AstroRoutes() },
          { installation, command, logger, options, base, dataListeners: new Set<() => void>() },
        )
        sessions.set(root, current)
        session = current

        // public/ is goatly's output directory (and where Gatsby plugins write their files): it
        // cannot be the directory Astro copies into its output. Gatsby's static/ is that directory.
        const goatlyOutput = path.join(root, "public")
        if (samePath(fileURLToPath(config.publicDir), goatlyOutput)) {
          updateConfig({ publicDir: pathToFileURL(path.join(root, "static") + path.sep) })
          logger.info(
            "publicDir is ./static (the Gatsby site's): ./public is the output directory of goatly",
          )
        }
        if (samePath(fileURLToPath(config.outDir), goatlyOutput))
          throw new Error(
            "@goatly/astro: Astro's outDir is ./public, the output directory of goatly. Use another outDir (Astro's default is ./dist).",
          )
        if (base && command === "dev")
          logger.warn(
            `Astro's base ("${config.base}") is not supported in \`astro dev\` yet: goatly serves its pages without a path prefix in development, like \`gatsby develop\`.`,
          )
        if (!config.integrations.some((integration) => integration.name === "@astrojs/react"))
          logger.info(
            "Add @astrojs/react to use the site's React components in Astro pages (goatly's own pages don't need it).",
          )

        const { plugin, reloadPages } = bridgeVitePlugin({
          root,
          installation,
          base,
          trailingSlash: config.trailingSlash,
          ready: () => ready(current),
        })
        current.reloadPages = reloadPages
        updateConfig({ vite: { plugins: [plugin] } })
        // the URL of the request, for components that ask for the location while Astro renders them
        addMiddleware({
          order: "pre",
          entrypoint: pathToFileURL(path.join(runtimeDir, "middleware.js")),
        })
        registerBridge(createBridge(current))
      },

      "astro:config:done": ({ config }) => {
        // Both frameworks take `src/pages` for their pages directory. Astro serves its .js/.ts
        // files as endpoints, and goatly would build Astro's endpoints as pages.
        const astroPages = fileURLToPath(new URL("./pages/", config.srcDir))
        const gatsbyPages = path.join(fileURLToPath(config.root), "src", "pages")
        if (samePath(astroPages, gatsbyPages) && hasScriptFiles(gatsbyPages))
          throw new Error(
            "@goatly/astro: src/pages is the pages directory of both Astro and the Gatsby site. " +
              "Astro would serve the Gatsby pages (.js/.ts files) as endpoints, and goatly would " +
              "build Astro's endpoints as pages. Give Astro a source directory of its own, e.g. " +
              '`srcDir: "./astro"` in astro.config: its pages are then in astro/pages, and src/ ' +
              "stays the Gatsby site's.",
          )
      },

      "astro:routes:resolved": ({ routes }) => {
        session?.routes.set(routes)
      },

      "astro:server:setup": async ({ server }) => {
        // (not the servers Astro creates to load the content config: they don't listen)
        if (!session || session.command !== "dev" || !server.httpServer) return
        const current = session
        await stopDev(current)
        await startDev(current, server.httpServer as Server)
        // before Vite's own middlewares and Astro's request handler
        server.middlewares.use(createDevMiddleware(current))
      },

      "astro:server:done": async () => {
        if (session) await stopDev(session)
      },

      "astro:build:start": async () => {
        // goatly's build: all its pages, into public/. (A content collection that reads the data
        // layer started it already.) Its data layer then answers the queries of Astro's pages.
        if (session) await startWithoutServer(session)
      },

      "astro:build:done": async ({ dir, pages: astroPages, logger }) => {
        if (!session?.started) return
        const { host } = await session.started
        // images and other files that queries of Astro's pages asked for (gatsby-plugin-sharp)
        await host.waitForJobs()
        const pages = host.getPages()
        const astroDir = fileURLToPath(dir)
        const result = mergeOutput({
          goatlyDir: host.getSite().publicDir,
          astroDir,
          pages,
          astroPages: astroPages.map((page) => page.pathname),
        })
        // for goatly's browser runtime: Astro's pages are not its own
        host.writeHostPageMarkers(
          astroDir,
          astroPages.map((page) => `/${page.pathname}`),
        )
        logger.info(
          `goatly: ${pages.length - result.shadowed.length} pages (${result.copied} files) added to Astro's output`,
        )
        if (result.shadowed.length) {
          const list = result.shadowed.slice(0, 20).join(", ")
          const more = result.shadowed.length > 20 ? `, … (${result.shadowed.length})` : ""
          logger.warn(
            `Astro and goatly both built ${result.shadowed.length === 1 ? "this page" : "these pages"}: ${list}${more}. ` +
              "Astro's is used. Remove the Gatsby page (its file in src/pages, or its createPage call in gatsby-node).",
          )
        }
      },
    },
  }
}
