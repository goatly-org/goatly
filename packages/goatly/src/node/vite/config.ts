import path from "node:path"
import { mergeConfig, type InlineConfig, type PluginOption } from "vite"
import react from "@vitejs/plugin-react"
import { store } from "../redux"
import { reporter } from "../reporter"
import { apiRunnerNode } from "../api-runner"
import {
  goatlyTransformPlugins,
  goatlyVitePlugin,
  VIRTUAL,
  type GoatlyPluginContext,
} from "./plugin"
import { findStaticImageBabelPlugin, staticImagePlugin } from "./static-image"
import { findStyledComponentsBabelOptions, styledComponentsPlugin } from "./styled-components"
import {
  createReactCompilerTransform,
  resolveReactCompiler,
  type SharedReactCompilations,
} from "./react-compiler"
import { clientEntry, routerIndex, runtimeDir, runtimeIndex, ssrEntry } from "./paths"
import { slash } from "../utils/paths"
import { proxyToVite } from "../config"
import { getRenderer } from "../renderer"
import { SSR_BUILD_DIR } from "../cache-layout"
import { nodeModulesPluginNames, nodeModulesPlugins, nonSourceNodeModulesRe } from "./source-files"
import { pluginCommonJsDeps } from "./plugin-deps"
import { pluginCacheFilesPlugin } from "./plugin-cache-files"
import { webpackProvidePlugin, webpackProvideToInject, type Inject } from "./webpack-provide"

const hasPlugin = (name: string) => store.getState().flattenedPlugins.some((p) => p.name === name)

export type ViteStage = "develop" | "develop-html" | "build-javascript" | "build-html"

/** what the defines of the runtime are made of (see {@link runtimeDefines}) */
export interface RuntimeValues {
  /** the prefix of the site's assets: `assetPrefix` + `pathPrefix` */
  pathPrefix: string
  /** the prefix of the site's pages: `pathPrefix` */
  basePath: string
  assetPrefix: string
  trailingSlash: "always" | "never" | "ignore"
  prefetch: "viewport" | "intent" | false
  /** see `ProgramState.hosted` */
  hosted: boolean
  stage: ViteStage
}

/**
 * The globals that goatly's runtime modules and the site's code read, like Gatsby's DefinePlugin
 * ones: for goatly's own bundles ({@link getDefines}) and for a host that bundles components of the
 * site itself (see `node/host.ts`).
 */
export function runtimeDefines(values: RuntimeValues): Record<string, string> {
  const defines: Record<string, string> = {
    __PATH_PREFIX__: JSON.stringify(values.pathPrefix),
    __BASE_PATH__: JSON.stringify(values.basePath),
    __ASSET_PREFIX__: JSON.stringify(values.assetPrefix),
    __TRAILING_SLASH__: JSON.stringify(values.trailingSlash),
    __PREFETCH__: JSON.stringify(values.prefetch),
    // (see runtime/loader.ts: URLs without a page are the host's)
    __HOSTED__: JSON.stringify(values.hosted),
    "process.env.BUILD_STAGE": JSON.stringify(values.stage),
    "process.env.GATSBY_SLICES": JSON.stringify(false),
    // Libraries like @apollo/client 3.x read a global `__DEV__` that they set up in a
    // `sideEffects: false` module. Rolldown drops that setup when bundling (Gatsby's webpack
    // SSR build loads such packages from node_modules instead), so provide it here.
    __DEV__: JSON.stringify(!values.stage.startsWith("build")),
  }
  // webpack 5 (and so Gatsby) still replaces Node's `global` in browser bundles; older npm packages
  // read it. Node has it, so only the client gets it.
  if (values.stage === "develop" || values.stage === "build-javascript")
    defines.global = "globalThis"
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("GATSBY_") && value !== undefined)
      defines[`process.env.${key}`] = JSON.stringify(value)
  }
  return defines
}

/** Values exposed to the bundle like Gatsby's DefinePlugin globals. */
function getDefines(stage: ViteStage): Record<string, string> {
  const { config, program } = store.getState()
  const prefixPaths = program.prefixPaths
  const basePath = (prefixPaths && config.pathPrefix) || ""
  const assetPrefix = (prefixPaths && config.assetPrefix) || ""
  return runtimeDefines({
    pathPrefix: assetPrefix ? `${assetPrefix}${basePath}` : basePath,
    basePath,
    assetPrefix,
    trailingSlash: config.trailingSlash,
    prefetch: config.prefetch ?? "viewport",
    hosted: !!program.hosted,
    stage,
  })
}

/** what onCreateWebpackConfig gives a stage's Vite config (see runWebpackCompat) */
export interface WebpackCompat {
  alias: Record<string, string>
  define: Record<string, string>
  /** a ProvidePlugin's definitions, as Rolldown's `inject` */
  provide: Inject
}

/** the onCreateWebpackConfig run in progress: runs wait for it (see runWebpackCompat) */
let webpackCompatQueue: Promise<unknown> = Promise.resolve()

/**
 * Compatibility shim for `onCreateWebpackConfig`: plugins are called with webpack-like
 * helpers and the parts of the config that have a Vite equivalent (resolve.alias,
 * DefinePlugin and ProvidePlugin definitions) are translated. Everything else is ignored.
 *
 * One stage at a time: plugins write to the store's single webpack config, which a run resets and
 * reads back – two stages at once (the build creates the client and SSR configs together) could
 * reset or read each other's aliases and definitions.
 */
export function runWebpackCompat(stage: ViteStage): Promise<WebpackCompat> {
  const run = webpackCompatQueue.then(() => runWebpackCompatNow(stage))
  webpackCompatQueue = run.catch(() => {})
  return run
}

async function runWebpackCompatNow(stage: ViteStage): Promise<WebpackCompat> {
  const plugins = store
    .getState()
    .flattenedPlugins.filter((p) => p.nodeAPIs.includes("onCreateWebpackConfig"))
  if (plugins.length === 0) return { alias: {}, define: {}, provide: {} }
  const marker =
    (kind: string) =>
    (...args: unknown[]) => ({ __goatlyWebpackPlugin: kind, args })
  const rule =
    (kind: string) =>
    (options: unknown = {}) => ({ __goatlyRule: kind, options })
  const pluginsHelper = new Proxy({} as Record<string, (...a: unknown[]) => unknown>, {
    get: (_t, kind: string) => marker(kind),
  })
  const rulesHelper = new Proxy({} as Record<string, (...a: unknown[]) => unknown>, {
    get: (_t, kind: string) => rule(kind),
  })
  const loadersHelper = new Proxy({} as Record<string, (...a: unknown[]) => unknown>, {
    get: (_t, kind: string) => (options: unknown) => ({ loader: kind, options }),
  })
  // As in Gatsby, getConfig() is the config so far, with the earlier plugins' setWebpackConfig,
  // so `replaceWebpackConfig(getConfig())` (e.g. gatsby-plugin-svgr-svgo) keeps their settings
  const base = {
    mode: stage.startsWith("build") ? "production" : "development",
    resolve: { alias: {}, extensions: [], plugins: [] },
    module: { rules: [] },
    plugins: [],
  }
  store.dispatch({ type: "REPLACE_WEBPACK_CONFIG", payload: base })
  await apiRunnerNode("onCreateWebpackConfig", {
    stage,
    getConfig: () => store.getState().webpack,
    rules: rulesHelper,
    loaders: loadersHelper,
    plugins: pluginsHelper,
  })
  const webpack = store.getState().webpack as any
  const alias: Record<string, string> = {}
  const define: Record<string, string> = {}
  const provide: Inject = {}
  const rawAlias = webpack?.resolve?.alias
  if (rawAlias && typeof rawAlias === "object" && !Array.isArray(rawAlias)) {
    for (const [k, v] of Object.entries(rawAlias))
      if (typeof v === "string") alias[k.replace(/\$$/, "")] = v
  }
  for (const p of webpack?.plugins ?? []) {
    if (p?.__goatlyWebpackPlugin === "define" && p.args?.[0]) Object.assign(define, p.args[0])
    else if (p?.__goatlyWebpackPlugin === "provide")
      Object.assign(provide, webpackProvideToInject(p.args?.[0]))
    // (webpack's ProvidePlugin keeps its definitions in `definitions` too)
    else if (p?.constructor?.name === "ProvidePlugin")
      Object.assign(provide, webpackProvideToInject(p.definitions))
    else if (p?.definitions) Object.assign(define, p.definitions)
  }
  // (settings that a plugin changed: base's own objects are kept by reference)
  const ignored = Object.keys(webpack ?? {}).filter(
    (k) => !["resolve", "plugins"].includes(k) && webpack[k] !== (base as any)[k],
  )
  if (ignored.length)
    reporter.verbose(
      `onCreateWebpackConfig: ignoring webpack-only settings (${ignored.join(", ")})`,
    )
  return { alias, define, provide }
}

async function runViteConfigApi(stage: ViteStage, base: InlineConfig): Promise<InlineConfig> {
  const results = await apiRunnerNode("onCreateViteConfig", { stage, getConfig: () => base })
  let merged = base
  for (const r of results)
    if (r && typeof r === "object") merged = mergeConfig(merged, r as InlineConfig)
  return merged
}

/** Aliases from onCreateWebpackConfig, except for specifiers the renderer provides. */
function webpackAliases(
  aliases: Record<string, string>,
  owned: string[] | undefined,
  rendererName: string,
) {
  return Object.entries(aliases)
    .filter(([find]) => {
      if (!owned?.includes(find)) return true
      reporter.verbose(
        `onCreateWebpackConfig: ignoring the alias for "${find}" (the renderer "${rendererName}" provides it)`,
      )
      return false
    })
    .map(([find, replacement]) => ({ find, replacement }))
}

/** what a stage's config hooks gave (see runViteStageHooks) */
export interface ViteStageHooks {
  /** the aliases and definitions of onCreateWebpackConfig */
  webpackCompat: WebpackCompat
  /** onCreateBabelConfig ran: its settings are in the store (`babelrc.stages[stage]`) */
  babelConfigured: boolean
}

/**
 * Runs a stage's config hooks: onCreateWebpackConfig (translated, see runWebpackCompat) and
 * onCreateBabelConfig (its settings go to the store). The bundler's child process gets their
 * results from the main process, where plugins have the state of bootstrap (e.g. what they set up
 * in onPreInit).
 */
export async function runViteStageHooks(stage: ViteStage): Promise<ViteStageHooks> {
  const webpackCompat = await runWebpackCompat(stage)
  await apiRunnerNode("onCreateBabelConfig", { stage })
  return { webpackCompat, babelConfigured: true }
}

export interface CreateViteConfigOptions {
  stage: ViteStage
  ctx: GoatlyPluginContext
  /** the stage's config hooks ran already (else they run now, see runViteStageHooks) */
  hooks?: ViteStageHooks
  /** for the two builds of a bundle: what React Compiler compiled, for the other build */
  reactCompilations?: SharedReactCompilations
}

export async function createViteConfig({
  stage,
  ctx,
  hooks,
  reactCompilations,
}: CreateViteConfigOptions): Promise<InlineConfig> {
  const { config, program } = store.getState()
  const directory = program.directory
  const isBuild = stage.startsWith("build")
  const isSSR = stage === "build-html" || stage === "develop-html"
  const prefix = program.prefixPaths ? `${config.assetPrefix || ""}${config.pathPrefix || ""}` : ""
  const webpackCompat = hooks ? hooks.webpackCompat : await runWebpackCompat(stage)
  if (!hooks?.babelConfigured) await apiRunnerNode("onCreateBabelConfig", { stage })
  const styledComponentsBabel = findStyledComponentsBabelOptions(stage)
  const staticImageBabel = findStaticImageBabelPlugin(stage)

  const renderer = getRenderer()
  const rendererConfig = (await renderer.vite?.({ stage, isBuild, root: directory })) ?? {}

  const alias = [
    { find: /^gatsby$/, replacement: runtimeIndex },
    { find: /^gatsby-link$/, replacement: runtimeIndex },
    { find: /^gatsby-script$/, replacement: runtimeIndex },
    { find: /^goatly$/, replacement: runtimeIndex },
    { find: /^@reach\/router$/, replacement: routerIndex },
    { find: /^@gatsbyjs\/reach-router$/, replacement: routerIndex },
    { find: /^goatly\/router$/, replacement: routerIndex },
    // core's runtime modules, e.g. for a renderer's runtime modules: whatever name the site
    // installed goatly under (and from packages that cannot resolve it themselves)
    {
      find: /^(?:goatly|gatsby)\/runtime\/(.+?)(?:\.js)?$/,
      replacement: `${slash(runtimeDir)}/$1.js`,
    },
    ...webpackAliases(webpackCompat.alias, rendererConfig.ownedSpecifiers, renderer.name),
  ]

  // goatly's own (pre-compiled) runtime must never get Fast Refresh instrumentation or the
  // site's JSX transform, even when linked into a workspace (its real path is then outside
  // node_modules); the renderer's runtime modules no Fast Refresh either
  const dirRe = (dir: string) =>
    new RegExp(`^${slash(dir).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/`)
  const runtimeRe = dirRe(runtimeDir)
  const rendererRuntimeRes = [
    ...new Set(Object.values(renderer.runtime).map((file) => path.dirname(file))),
  ].map(dirRe)
  const reactCompilerOptions = await resolveReactCompiler(stage, renderer.name)
  const reactCompiler = reactCompilerOptions
    ? await createReactCompilerTransform(reactCompilerOptions, directory, reactCompilations)
    : undefined

  // develop: the CommonJS dependencies of the plugins' browser entries are pre-bundled (plugin-deps.ts)
  const pluginDeps = isBuild ? undefined : pluginCommonJsDeps(nodeModulesPlugins(), directory)

  const reactPlugin = react({
    jsxRuntime: config.jsxRuntime,
    jsxImportSource: config.jsxImportSource,
    include: /\.(mdx|[jt]sx?|mjs)$/,
    exclude: [/\/node_modules\//, runtimeRe, ...rendererRuntimeRes],
  }) as PluginOption

  const goatlyCtx: GoatlyPluginContext = {
    ...ctx,
    jsxRuntime: config.jsxRuntime,
    jsxImportSource: config.jsxImportSource,
    reactCompiler,
    // goatly's own runtime and the renderer's are never compiled again
    precompiledDirs: [runtimeRe, ...rendererRuntimeRes],
  }

  let viteConfig: InlineConfig = {
    configFile: false,
    root: directory,
    base: `${prefix}/`,
    mode: isBuild ? "production" : "development",
    publicDir: path.join(directory, "static"),
    cacheDir: path.join(program.cacheDir, "vite"),
    logLevel: process.env.GOATLY_VITE_LOG ? "info" : "warn",
    clearScreen: false,
    appType: "custom",
    envPrefix: ["GATSBY_", "VITE_"],
    define: { ...getDefines(stage), ...webpackCompat.define },
    // CSS Modules export their class names as in Gatsby (css-loader's exportLocalsConvention
    // "dashesOnly"): `.copy-wrapper` as `copyWrapper`, which sites import by name, and not as is
    css: { modules: { localsConvention: "dashesOnly" } },
    resolve: {
      alias,
      dedupe: rendererConfig.dedupe,
      // a tsconfig.json's `paths` and `baseUrl`: the build's Rolldown reads them by itself, but
      // only for an import that Vite did not resolve, and develop not at all
      tsconfigPaths: true,
    },
    oxc: {
      // .js/.mjs files with JSX are compiled by the goatly plugin. In node_modules only
      // gatsby themes and the files of npm plugins (e.g. their gatsby-browser.ts) are compiled.
      include: /\.(m?ts|[jt]sx)$/,
      exclude: [nonSourceNodeModulesRe(), runtimeRe],
      jsx: {
        runtime: config.jsxRuntime === "classic" ? "classic" : "automatic",
        importSource: config.jsxImportSource,
      },
    } as any,
    plugins: [
      // before the goatly plugin, which compiles the JSX of .js files
      ...(staticImageBabel ? [staticImagePlugin(staticImageBabel)] : []),
      goatlyVitePlugin(goatlyCtx),
      ...goatlyTransformPlugins(goatlyCtx),
      ...(styledComponentsBabel ? [styledComponentsPlugin(styledComponentsBabel)] : []),
      reactPlugin,
      pluginCacheFilesPlugin(program.cacheDir, store.getState().flattenedPlugins),
      ...(Object.keys(webpackCompat.provide).length
        ? [webpackProvidePlugin(webpackCompat.provide)]
        : []),
      ...(rendererConfig.plugins ?? []),
    ],
    optimizeDeps: {
      // (the renderer's modules are scanned as entries instead, see develop/index.ts)
      // plugin packages are served like site code: gatsby-browser files import their modules by path,
      // so a pre-bundled copy for the site's imports of the package would duplicate them (e.g. contexts)
      exclude: [
        "goatly",
        "gatsby",
        VIRTUAL.renderer,
        VIRTUAL.rendererServer,
        VIRTUAL.rendererClient,
        ...nodeModulesPluginNames(),
      ],
      entries: [],
      include: pluginDeps,
      // the ProvidePlugin of onCreateWebpackConfig, in the dependencies that develop pre-bundles
      // for the browser (see webpackProvidePlugin)
      rolldownOptions: Object.keys(webpackCompat.provide).length
        ? { transform: { inject: webpackCompat.provide } }
        : undefined,
    },
    server: {
      middlewareMode: true,
      hmr: true,
      watch: { ignored: ["**/.cache/**", "**/public/**", "**/*.goatly-*.mjs"] },
      // Gatsby's `proxy` option (develop only, like Gatsby)
      proxy: stage === "develop" ? proxyToVite(config.proxy) : undefined,
    },
    ssr: {
      noExternal: isBuild ? true : nodeModulesPluginNames(),
      external: rendererConfig.ssrExternal,
    },
    build: isSSR
      ? {
          ssr: ssrEntry,
          // (next to page-ssr: the build moves the changed files into it, see syncDirectory)
          outDir: path.join(program.cacheDir, SSR_BUILD_DIR),
          emptyOutDir: true,
          copyPublicDir: false,
          minify: false,
          sourcemap: false,
          reportCompressedSize: false,
          rolldownOptions: {
            output: {
              format: "esm",
              entryFileNames: "render-page.mjs",
              chunkFileNames: "chunks/[name]-[hash].mjs",
            },
          },
        }
      : {
          outDir: program.publicDir,
          emptyOutDir: false,
          manifest: true,
          assetsDir: "assets",
          sourcemap: false,
          reportCompressedSize: false,
          modulePreload: { polyfill: false },
          rolldownOptions: {
            input: { app: clientEntry },
            // gatsby-plugin-offline finds the client entry by its name `app-*.js` at the root of
            // public/ (webpack.stats.json), as Gatsby writes it, and its service worker checks that
            // this file is cached before it serves a page offline
            output: hasPlugin("gatsby-plugin-offline")
              ? { entryFileNames: "app-[hash].js" }
              : undefined,
          },
        },
  }
  if (config.vite) {
    const user =
      typeof config.vite === "function"
        ? await config.vite({ command: isBuild ? "build" : "serve", stage })
        : config.vite
    if (user) viteConfig = mergeConfig(viteConfig, user)
  }
  viteConfig = await runViteConfigApi(stage, viteConfig)
  return viteConfig
}
