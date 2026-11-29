import path from "node:path"
import { mergeConfig, type InlineConfig, type PluginOption } from "vite"
import react from "@vitejs/plugin-react"
import { store } from "../redux"
import { reporter } from "../reporter"
import { apiRunnerNode } from "../api-runner"
import { littleGatsbyVitePlugin, VIRTUAL, type LittleGatsbyPluginContext } from "./plugin"
import { findStyledComponentsBabelOptions, styledComponentsPlugin } from "./styled-components"
import { createReactCompilerTransform, resolveReactCompiler } from "./react-compiler"
import { clientEntry, routerIndex, runtimeDir, runtimeIndex, ssrEntry } from "./paths"
import { slash } from "../utils/paths"
import { proxyToVite } from "../config"
import { getRenderer } from "../renderer"
import { SSR_BUILD_DIR } from "../cache-layout"
import {
  isSourceFile,
  nodeModulesPluginDirs,
  nodeModulesPluginNames,
  nonSourceNodeModulesRe,
} from "./source-files"
import { runPreprocessSource } from "../query/compile"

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

/**
 * Compatibility shim for `onCreateWebpackConfig`: plugins are called with webpack-like
 * helpers and the parts of the config that have a Vite equivalent (resolve.alias,
 * DefinePlugin definitions) are translated. Everything else is ignored.
 */
async function runWebpackCompat(
  stage: ViteStage,
): Promise<{ alias: Record<string, string>; define: Record<string, string> }> {
  const plugins = store
    .getState()
    .flattenedPlugins.filter((p) => p.nodeAPIs.includes("onCreateWebpackConfig"))
  if (plugins.length === 0) return { alias: {}, define: {} }
  store.dispatch({ type: "REPLACE_WEBPACK_CONFIG", payload: {} })
  const marker =
    (kind: string) =>
    (...args: unknown[]) => ({ __lgWebpackPlugin: kind, args })
  const rule =
    (kind: string) =>
    (options: unknown = {}) => ({ __lgRule: kind, options })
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
    if (p?.__lgWebpackPlugin === "define" && p.args?.[0]) Object.assign(define, p.args[0])
    else if (p?.definitions) Object.assign(define, p.definitions)
  }
  const ignored = Object.keys(webpack ?? {}).filter((k) => !["resolve", "plugins"].includes(k))
  if (ignored.length)
    reporter.verbose(
      `onCreateWebpackConfig: ignoring webpack-only settings (${ignored.join(", ")})`,
    )
  return { alias, define }
}

/**
 * gatsby-plugin-image's StaticImage gets its image data from the plugin's Babel plugin
 * (`babel-plugin-parse-static-images`, registered via setBabelPlugin), which little-gatsby doesn't
 * run: the little-gatsby-plugin-image add-on stands in for it. Without the add-on, every
 * StaticImage would render nothing.
 */
export function staticImageWarning(): string | undefined {
  const { babelrc, flattenedPlugins } = store.getState()
  const stages: Record<string, { plugins?: any[] }> = babelrc.stages
  const registered = Object.values(stages).some((stage) =>
    (stage?.plugins ?? []).some(
      (p) => typeof p?.name === "string" && /babel-plugin-parse-static-images/.test(p.name),
    ),
  )
  if (!registered || flattenedPlugins.some((p) => p.name === "little-gatsby-plugin-image"))
    return undefined
  return `gatsby-plugin-image's StaticImage needs the little-gatsby-plugin-image plugin: install it and add "little-gatsby-plugin-image" to the plugins in gatsby-config (GatsbyImage works without it).`
}

let staticImageWarned = false
function warnIfStaticImageUnsupported() {
  const warning = staticImageWarning()
  if (!warning || staticImageWarned) return
  staticImageWarned = true
  reporter.warn(warning)
}

async function runViteConfigApi(stage: ViteStage, base: InlineConfig): Promise<InlineConfig> {
  const pluginDirs = nodeModulesPluginDirs()
  const results = await apiRunnerNode("onCreateViteConfig", {
    stage,
    getConfig: () => base,
    // for transforms that stand in for a plugin's Babel plugin (e.g. little-gatsby-plugin-image):
    // the files Gatsby runs the site's Babel config on, and the plugins' preprocessSource of a file
    // (once per contents, shared with query extraction)
    isSourceFile: (file: string) => isSourceFile(file, pluginDirs),
    preprocessSource: (file: string, contents: string) => runPreprocessSource(file, contents),
  })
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

export interface CreateViteConfigOptions {
  stage: ViteStage
  ctx: LittleGatsbyPluginContext
}

export async function createViteConfig({
  stage,
  ctx,
}: CreateViteConfigOptions): Promise<InlineConfig> {
  const { config, program } = store.getState()
  const directory = program.directory
  const isBuild = stage.startsWith("build")
  const isSSR = stage === "build-html" || stage === "develop-html"
  const prefix = program.prefixPaths ? `${config.assetPrefix || ""}${config.pathPrefix || ""}` : ""
  const webpackCompat = await runWebpackCompat(stage)
  await apiRunnerNode("onCreateBabelConfig", { stage })
  const styledComponentsBabel = findStyledComponentsBabelOptions(stage)
  warnIfStaticImageUnsupported()

  const renderer = getRenderer()
  const rendererConfig = (await renderer.vite?.({ stage, isBuild, root: directory })) ?? {}

  const alias = [
    { find: /^gatsby$/, replacement: runtimeIndex },
    { find: /^gatsby-link$/, replacement: runtimeIndex },
    { find: /^gatsby-script$/, replacement: runtimeIndex },
    { find: /^little-gatsby$/, replacement: runtimeIndex },
    { find: /^@reach\/router$/, replacement: routerIndex },
    { find: /^@gatsbyjs\/reach-router$/, replacement: routerIndex },
    { find: /^little-gatsby\/router$/, replacement: routerIndex },
    // core's runtime modules, e.g. for a renderer's runtime modules: whatever name the site
    // installed little-gatsby under (and from packages that cannot resolve it themselves)
    {
      find: /^(?:little-)?gatsby\/runtime\/(.+?)(?:\.js)?$/,
      replacement: `${slash(runtimeDir)}/$1.js`,
    },
    ...webpackAliases(webpackCompat.alias, rendererConfig.ownedSpecifiers, renderer.name),
  ]

  // little-gatsby's own (pre-compiled) runtime must never get Fast Refresh instrumentation or the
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
    logLevel: process.env.LITTLE_GATSBY_VITE_LOG ? "info" : "warn",
    clearScreen: false,
    appType: "custom",
    envPrefix: ["GATSBY_", "VITE_"],
    define: { ...getDefines(stage), ...webpackCompat.define },
    resolve: {
      alias,
      dedupe: rendererConfig.dedupe,
    },
    oxc: {
      // .js/.mjs files with JSX are compiled by the little-gatsby plugin. In node_modules only
      // gatsby themes and the files of npm plugins (e.g. their gatsby-browser.ts) are compiled.
      include: /\.(m?ts|[jt]sx)$/,
      exclude: [nonSourceNodeModulesRe(), runtimeRe],
      jsx: {
        runtime: config.jsxRuntime === "classic" ? "classic" : "automatic",
        importSource: config.jsxImportSource,
      },
    } as any,
    plugins: [
      littleGatsbyVitePlugin({
        ...ctx,
        jsxRuntime: config.jsxRuntime,
        jsxImportSource: config.jsxImportSource,
        reactCompiler,
        // little-gatsby's own runtime and the renderer's are never compiled again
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
        "little-gatsby",
        "gatsby",
        VIRTUAL.renderer,
        VIRTUAL.rendererServer,
        VIRTUAL.rendererClient,
        ...nodeModulesPluginNames(),
      ],
      entries: [],
    },
    server: {
      middlewareMode: true,
      hmr: true,
      watch: { ignored: ["**/.cache/**", "**/public/**", "**/*.lg-*.mjs"] },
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
