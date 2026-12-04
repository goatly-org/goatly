import path from "node:path"
import { mergeConfig, type InlineConfig, type PluginOption } from "vite"
import react from "@vitejs/plugin-react"
import { store } from "../redux"
import { reporter } from "../reporter"
import { apiRunnerNode } from "../api-runner"
import { goatlyVitePlugin, VIRTUAL, type GoatlyPluginContext } from "./plugin"
import { findStaticImageBabelPlugin, staticImagePlugin } from "./static-image"
import { findStyledComponentsBabelOptions, styledComponentsPlugin } from "./styled-components"
import { createReactCompilerTransform, resolveReactCompiler } from "./react-compiler"
import { clientEntry, routerIndex, runtimeDir, runtimeIndex, ssrEntry } from "./paths"
import { slash } from "../utils/paths"
import { proxyToVite } from "../config"
import { getRenderer } from "../renderer"
import { SSR_BUILD_DIR } from "../cache-layout"
import { nodeModulesPluginNames, nodeModulesPlugins, nonSourceNodeModulesRe } from "./source-files"
import { pluginCommonJsDeps } from "./plugin-deps"
import {
  isSsrStage,
  nullLoaderPlugin,
  nullLoaderRules,
  webpackRules,
  type NullRule,
} from "./null-loader"

export type ViteStage = "develop" | "develop-html" | "build-javascript" | "build-html"

/** Values exposed to the bundle like Gatsby's DefinePlugin globals. */
export function getDefines(stage: ViteStage): Record<string, string> {
  const { config, program } = store.getState()
  const prefixPaths = program.prefixPaths
  const basePath = (prefixPaths && config.pathPrefix) || ""
  const assetPrefix = (prefixPaths && config.assetPrefix) || ""
  const pathPrefix = assetPrefix ? `${assetPrefix}${basePath}` : basePath
  const defines: Record<string, string> = {
    __PATH_PREFIX__: JSON.stringify(pathPrefix),
    __BASE_PATH__: JSON.stringify(basePath),
    __ASSET_PREFIX__: JSON.stringify(assetPrefix),
    __TRAILING_SLASH__: JSON.stringify(config.trailingSlash),
    __PREFETCH__: JSON.stringify(config.prefetch ?? "viewport"),
    "process.env.BUILD_STAGE": JSON.stringify(stage),
    "process.env.GATSBY_SLICES": JSON.stringify(false),
    // Libraries like @apollo/client 3.x read a global `__DEV__` that they set up in a
    // `sideEffects: false` module. Rolldown drops that setup when bundling (Gatsby's webpack
    // SSR build loads such packages from node_modules instead), so provide it here.
    __DEV__: JSON.stringify(!stage.startsWith("build")),
  }
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("GATSBY_") && value !== undefined)
      defines[`process.env.${key}`] = JSON.stringify(value)
  }
  return defines
}

export interface WebpackCompat {
  alias: Record<string, string>
  define: Record<string, string>
  /** module.rules that use the null loader (see null-loader.ts) */
  nullRules: NullRule[]
}

/** the onCreateWebpackConfig run in progress: runs wait for it (see runWebpackCompat) */
let webpackCompatQueue: Promise<unknown> = Promise.resolve()

/**
 * Compatibility shim for `onCreateWebpackConfig`: plugins are called with webpack-like
 * helpers and the parts of the config that have a Vite equivalent (resolve.alias,
 * DefinePlugin definitions, module.rules with the null loader) are translated. Everything else
 * is ignored.
 */
export function runWebpackCompat(stage: ViteStage | "develop-html"): Promise<WebpackCompat> {
  // One stage at a time: the stages share the webpack config in the store, and the build creates
  // the configs of build-javascript and build-html concurrently (one stage's rules would end up
  // in the other's config)
  const run = webpackCompatQueue.then(() => runWebpackCompatStage(stage))
  webpackCompatQueue = run.catch(() => {})
  return run
}

async function runWebpackCompatStage(stage: ViteStage | "develop-html"): Promise<WebpackCompat> {
  const plugins = store
    .getState()
    .flattenedPlugins.filter((p) => p.nodeAPIs.includes("onCreateWebpackConfig"))
  if (plugins.length === 0) return { alias: {}, define: {}, nullRules: [] }
  store.dispatch({ type: "REPLACE_WEBPACK_CONFIG", payload: {} })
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
  const config = {
    mode: stage.startsWith("build") ? "production" : "development",
    resolve: { alias: {}, extensions: [] },
    module: { rules: [] },
    plugins: [],
  }
  await apiRunnerNode("onCreateWebpackConfig", {
    stage,
    getConfig: () => config,
    rules: rulesHelper,
    loaders: loadersHelper,
    plugins: pluginsHelper,
  })
  const webpack = store.getState().webpack as any
  const alias: Record<string, string> = {}
  const define: Record<string, string> = {}
  const rawAlias = webpack?.resolve?.alias
  if (rawAlias && typeof rawAlias === "object" && !Array.isArray(rawAlias)) {
    for (const [k, v] of Object.entries(rawAlias))
      if (typeof v === "string") alias[k.replace(/\$$/, "")] = v
  }
  for (const p of webpack?.plugins ?? []) {
    if (p?.__goatlyWebpackPlugin === "define" && p.args?.[0]) Object.assign(define, p.args[0])
    else if (p?.definitions) Object.assign(define, p.definitions)
  }
  const nullRules = nullLoaderRules(webpack)
  // (module is only translated when it has nothing but null-loader rules)
  const moduleTranslated =
    Object.keys(webpack?.module ?? {}).every((k) => k === "rules") &&
    webpackRules(webpack).length === nullRules.length
  const ignored = Object.keys(webpack ?? {}).filter(
    (k) => !["resolve", "plugins"].includes(k) && !(k === "module" && moduleTranslated),
  )
  if (ignored.length)
    reporter.verbose(
      `onCreateWebpackConfig: ignoring webpack-only settings (${ignored.join(", ")})`,
    )
  return { alias, define, nullRules }
}

/**
 * The null-loader rules for the environments of a Vite config. A build config is for one stage;
 * the develop server has both environments, so onCreateWebpackConfig also runs for "develop-html"
 * there (like Gatsby, which runs it for every stage), for the rules of the SSR environment.
 */
async function nullRulesFor(stage: ViteStage, rules: NullRule[]) {
  if (stage === "develop")
    return { client: rules, server: (await runWebpackCompat("develop-html")).nullRules }
  return isSsrStage(stage) ? { client: [], server: rules } : { client: rules, server: [] }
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
  /**
   * the aliases, definitions and null-loader rules of onCreateWebpackConfig (no `nullRules`: the
   * main process couldn't send them to the bundler's child – a condition is a function – and the
   * stage's onCreateWebpackConfig runs again for them)
   */
  webpackCompat: Omit<WebpackCompat, "nullRules"> & { nullRules?: NullRule[] }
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
}

export async function createViteConfig({
  stage,
  ctx,
  hooks,
}: CreateViteConfigOptions): Promise<InlineConfig> {
  const { config, program } = store.getState()
  const directory = program.directory
  const isBuild = stage.startsWith("build")
  const isSSR = stage === "build-html" || stage === "develop-html"
  const prefix = program.prefixPaths ? `${config.assetPrefix || ""}${config.pathPrefix || ""}` : ""
  const webpackCompat = hooks ? hooks.webpackCompat : await runWebpackCompat(stage)
  // (rules the main process couldn't send to the bundler's child: the hooks run again for them)
  const nullRules = webpackCompat.nullRules ?? (await runWebpackCompat(stage)).nullRules
  const nullLoader = nullLoaderPlugin(await nullRulesFor(stage, nullRules))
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
    ? await createReactCompilerTransform(reactCompilerOptions, directory)
    : undefined

  // develop: the CommonJS dependencies of the plugins' browser entries are pre-bundled (plugin-deps.ts)
  const pluginDeps = isBuild ? undefined : pluginCommonJsDeps(nodeModulesPlugins(), directory)

  const reactPlugin = react({
    jsxRuntime: config.jsxRuntime,
    jsxImportSource: config.jsxImportSource,
    include: /\.(mdx|[jt]sx?|mjs)$/,
    exclude: [/\/node_modules\//, runtimeRe, ...rendererRuntimeRes],
  }) as PluginOption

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
    resolve: {
      alias,
      dedupe: rendererConfig.dedupe,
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
      // onCreateWebpackConfig's null-loader rules: before anything resolves or loads the modules
      ...(nullLoader ? [nullLoader] : []),
      // before the goatly plugin, which compiles the JSX of .js files
      ...(staticImageBabel ? [staticImagePlugin(staticImageBabel)] : []),
      goatlyVitePlugin({
        ...ctx,
        jsxRuntime: config.jsxRuntime,
        jsxImportSource: config.jsxImportSource,
        reactCompiler,
        // goatly's own runtime and the renderer's are never compiled again
        precompiledDirs: [runtimeRe, ...rendererRuntimeRes],
      }),
      ...(styledComponentsBabel ? [styledComponentsPlugin(styledComponentsBabel)] : []),
      reactPlugin,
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

export function pageComponentEntries(): string[] {
  return [...store.getState().components.keys()].map((c) => slash(c.split("?")[0]!))
}
