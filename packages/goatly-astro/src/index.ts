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
import { CoreNotFoundError, findCore, loadCore, type Core, type CoreInstallation } from "./core"
import { mergeOutput } from "./merge"
import { AstroRoutes, devTarget } from "./routes"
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
  /** dev: resolves `started` of a `ready()` that came before the dev server */
  whenStarted: Array<(core: Promise<Core>) => void>
  dev?: DevServer
  /** `host.HOST_PAGE_DATA` of the site's goatly */
  hostPageData: string
  /** dev: called when goatly's data changed (content collections load again) */
  dataListeners: Set<() => void | Promise<void>>
  /** dev: called once the data listeners are done (Astro's pages load again) */
  reloadListeners: Set<() => void>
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

async function loadSessionCore(session: Session): Promise<Core> {
  const core = await loadCore(session.installation)
  session.hostPageData = core.host.HOST_PAGE_DATA
  return core
}

/** Starts goatly for a command without a dev server: its build, or (sync) only its data layer. */
function startWithoutServer(session: Session): Promise<Core> {
  session.started ??= (async () => {
    const core = await loadSessionCore(session)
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
  return new Promise<Core>((resolve, reject) => {
    session.whenStarted.push((core) => core.then(resolve, reject))
  })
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
    version: 1,
    async ready() {
      await ready(session)
    },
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

/** The dev server: goatly answers the requests that are its own (see `devTarget`). */
function createDevMiddleware(session: Session, devBase: string) {
  const publicDir = path.join(session.root, "public")
  return (req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) => {
    const dev = session.dev
    const pathname = pathnameOf(req.url ?? "/")
    if (!dev || pathname === undefined) return next()
    const target = devTarget(
      { method: req.method ?? "GET", pathname, accept: String(req.headers.accept ?? "") },
      {
        devBase,
        routes: session.routes,
        hasPage: (p) => dev.hasPage(p),
        hasPublicFile(p) {
          const file = path.join(publicDir, p)
          if (!file.startsWith(publicDir + path.sep)) return false
          try {
            return fs.statSync(file).isFile()
          } catch {
            return false
          }
        },
      },
    )
    if (target === "astro") return next()
    if (target === "goatly") return dev.handle(req, res, next)
    res.statusCode = 200
    res.setHeader("Content-Type", "application/json; charset=utf-8")
    res.setHeader("Cache-Control", "no-store")
    res.end(session.hostPageData)
  }
}

async function startDev(session: Session, httpServer: Server | undefined, devBase: string) {
  const start = (async () => {
    const core = await loadSessionCore(session)
    const dev = await core.develop({
      directory: session.root,
      verbose: session.options.verbose,
      embedded: { base: devBase, server: httpServer },
    })
    session.dev = dev
    dev.onDataUpdate(() => {
      // first what reads the data (content collections), then the pages that show it
      void Promise.allSettled([...session.dataListeners].map(async (listener) => listener())).then(
        () => {
          for (const listener of session.reloadListeners) listener()
        },
      )
    })
    return core
  })()
  session.started = start
  for (const resolve of session.whenStarted.splice(0)) resolve(start)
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
  const devBase = `/${(options.devBase ?? "/__goatly/").replace(/^\/+|\/+$/g, "")}/`

  return {
    name: "@goatly/astro",
    hooks: {
      "astro:config:setup": ({ config, command, updateConfig, addMiddleware, logger }) => {
        const root = fileURLToPath(config.root)
        const installation = findCore(root)
        if (!installation) throw new CoreNotFoundError(root)
        const base = config.base.replace(/\/+$/, "")
        session = sessions.get(root) ?? {
          root,
          installation,
          command,
          logger,
          options,
          base,
          routes: new AstroRoutes(),
          whenStarted: [],
          hostPageData: "{}",
          dataListeners: new Set(),
          reloadListeners: new Set(),
        }
        Object.assign(session, { installation, command, logger, options, base })
        sessions.set(root, session)
        const current = session
        // (a restart of Astro's dev server: its new Vite server and content collections subscribe
        // again, the ones of the server that is gone must not be called any more)
        current.dataListeners.clear()
        current.reloadListeners.clear()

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

        updateConfig({
          vite: {
            plugins: [
              bridgeVitePlugin({
                root,
                installation,
                base,
                trailingSlash: config.trailingSlash,
                ready: () => ready(current),
                onDataUpdate(listener) {
                  current.reloadListeners.add(listener)
                  return () => current.reloadListeners.delete(listener)
                },
              }),
            ],
          },
        })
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
        await startDev(current, server.httpServer as Server, devBase)
        // before Vite's own middlewares and Astro's request handler
        server.middlewares.use(createDevMiddleware(current, devBase))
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
        const core = await session.started
        // images and other files that queries of Astro's pages asked for (gatsby-plugin-sharp)
        await core.host.waitForJobs()
        const site = core.host.getSite()
        const pages = core.host.getPages().map((page) => page.path)
        const result = mergeOutput({
          goatlyDir: site.publicDir,
          astroDir: fileURLToPath(dir),
          pagePaths: pages,
          astroPages: astroPages.map((page) => page.pathname),
          hostPageData: core.host.HOST_PAGE_DATA,
        })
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
