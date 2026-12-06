import { fork, type ChildProcess } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { PanicError, REPORTER_PROCESS_BRIDGE_ENV, reporter } from "../reporter"
import { store } from "../redux"
import type { RendererDescriptor } from "../renderer"
import type { ComponentState, Page, Redirect } from "../types"
import { preprocessedSources } from "../query/compile"
import { plainData } from "../utils/plain-data"
import type { ViteStage, ViteStageHooks } from "../vite/config"

/**
 * Bundling in a child process. Vite and Rolldown allocate their native memory with mimalloc,
 * which keeps it after the build: in the main process, about 750–850 MB of a site with 2,200
 * pages stayed allocated through the page queries and the HTML, about 40% of the build's peak. A
 * child process gives it back when it exits.
 *
 * The config hooks stay in the main process, which runs them one stage after the other:
 * onCreateWebpackConfig and onCreateBabelConfig may use what plugins set up in onPreInit or during
 * bootstrap (gatsby-plugin-layout's alias). The child loads the config and the plugins, runs
 * onPluginInit (like a query worker – and like Gatsby's workers), takes over the main process's
 * plugin options (their plain data: e.g. what onPreBootstrap computed) and runs onCreateViteConfig
 * and the builds: Vite configs and plugins are code, which can't be sent. It has no nodes.
 *
 * Every production build bundles this way (Node and Bun): the child's start – its config and plugins
 * load again – makes the HTML wait 0.5–1 s longer for the bundles, the total build time stays about
 * the same.
 */

const childFile = path.join(path.dirname(fileURLToPath(import.meta.url)), "bundle-child.js")

/** what the child needs to load the site (sent at once: it loads while the main process goes on) */
export interface BundlerInit {
  directory: string
  prefixPaths?: boolean
  verbose?: boolean
  renderer: RendererDescriptor | null
  cacheRun?: number
  /**
   * the plain data of each plugin's options, by its place in the flattened plugins: applied before
   * and after the child's onPluginInit (see bootstrapBundler)
   */
  pluginOptions: PluginOptionsData
}

export type PluginOptionsData = Array<{ name: string; options: unknown }>

/** the plain data of the plugins' options as bootstrap left them (e.g. what onPreBootstrap computed) */
export function pluginOptionsData(): PluginOptionsData {
  return store.getState().flattenedPlugins.map((p) => ({
    name: p.name,
    options: plainData(p.pluginOptions).value,
  }))
}

export type BuildStage = Extract<ViteStage, "build-javascript" | "build-html">
export const BUILD_STAGES: BuildStage[] = ["build-javascript", "build-html"]

/** a stage's Babel settings (see `babelrc.stages` in the store) */
export type BabelStage = { plugins: any[]; presets: any[]; options: Record<string, unknown> }

/** what the child bundles with: the main process's state after its config hooks */
export interface BundleInput {
  /** each stage's aliases, definitions and null-loader rules of onCreateWebpackConfig */
  hooks: Record<BuildStage, { webpackCompat: ViteStageHooks["webpackCompat"] }>
  /**
   * the settings of onCreateBabelConfig, by stage (also "develop": a setting without a stage
   * goes there, and is read for every stage); unset when they hold code (e.g. a function option):
   * then the child runs onCreateBabelConfig itself
   */
  babel?: Record<string, BabelStage>
  /** the pages, without their context (for match paths and the 404 pages of sections) */
  pages: Page[]
  /** the page components, without their pages */
  components: Array<Omit<ComponentState, "pages">>
  redirects: Redirect[]
  staticQueryResults: Array<[string, unknown]>
  /**
   * the files preprocessSource ran for, with their contents' digests: the child doesn't run it
   * again for them (gatsby-plugin-image's would create its images' jobs again)
   */
  preprocessed: Array<[string, string]>
}

export interface SerializedError {
  name: string
  message: string
  stack?: string
  /** its other own properties (plain data: e.g. Rolldown's `id`, `loc`, `frame`, `plugin`) */
  props?: Record<string, unknown>
}

export type ToBundler = { type: "init"; init: BundlerInit } | { type: "bundle"; input: BundleInput }

export type FromBundler =
  | { type: "done"; ssrOutDir?: string; cssCodeSplit: boolean }
  | { type: "error"; error: SerializedError }

export function serializeError(e: unknown): SerializedError {
  if (!(e instanceof Error)) return { name: "Error", message: String(e) }
  const own: Record<string, unknown> = {}
  for (const key of Object.keys(e)) own[key] = (e as unknown as Record<string, unknown>)[key]
  const props = plainData(own).value as Record<string, unknown>
  return { name: e.name, message: e.message, stack: e.stack, props }
}

function deserializeError(e: SerializedError): Error {
  const error = e.name === "PanicError" ? new PanicError(e.message) : new Error(e.message)
  Object.assign(error, e.props)
  if (e.name && e.name !== "PanicError") error.name = e.name
  if (e.stack) error.stack = e.stack
  return error
}

/**
 * A stage's onCreateWebpackConfig results as the child gets them: null-loader rules whose conditions
 * hold code (a function) can't be sent – without them, the child runs the stage's
 * onCreateWebpackConfig again for its rules
 */
function sendableWebpackCompat({
  webpackCompat,
}: {
  webpackCompat: ViteStageHooks["webpackCompat"]
}): ViteStageHooks["webpackCompat"] {
  try {
    structuredClone(webpackCompat.nullRules)
    return webpackCompat
  } catch {
    reporter.verbose(
      "onCreateWebpackConfig: a null-loader rule holds code – the bundler's process runs it again",
    )
    const { nullRules: _nullRules, ...rest } = webpackCompat
    return rest
  }
}

/**
 * The main process's state the child bundles with (after the config hooks, whose results are in
 * `hooks`) and the static query results
 */
export function bundleInput(
  hooks: Record<BuildStage, { webpackCompat: ViteStageHooks["webpackCompat"] }>,
  staticQueryResults: Map<string, unknown>,
): BundleInput {
  const state = store.getState()
  const babel = plainData(state.babelrc.stages)
  if (babel.lossy)
    reporter.verbose(
      "onCreateBabelConfig: its settings hold code – the bundler's process runs it again",
    )
  return {
    hooks: {
      "build-javascript": { webpackCompat: sendableWebpackCompat(hooks["build-javascript"]) },
      "build-html": { webpackCompat: sendableWebpackCompat(hooks["build-html"]) },
    },
    ...(babel.lossy ? {} : { babel: babel.value as Record<string, BabelStage> }),
    pages: [...state.pages.values()].map(({ context: _context, ...page }) => page as Page),
    components: [...state.components.values()].map(({ pages: _pages, ...c }) => c),
    redirects: state.redirects,
    staticQueryResults: [...staticQueryResults],
    preprocessed: preprocessedSources(),
  }
}

export interface BundleProcess {
  /** bundles with this input; resolves once the child is done and has exited */
  bundle(input: BundleInput): Promise<{ ssrOutDir?: string; cssCodeSplit: boolean }>
  /** stops the child (e.g. the build failed before it was done) */
  kill(): void
}

/** how long (ms) the child may take to exit once it is done */
const EXIT_GRACE_MS = 10_000

/** a short-flag cluster (`-e`, `-p`, `-pe`, `-i`, `-c`) that is an entry point, not an option */
const ENTRY_SHORT_FLAGS = /^-[eipc]+$/
/** long flags that are an entry point, with the ones that take a value (`--eval code`) */
const ENTRY_LONG_FLAGS = new Set(["--interactive", "--check", "--test", "--watch"])
const ENTRY_LONG_FLAGS_WITH_VALUE = new Set([
  "--eval",
  "--print",
  "--input-type",
  "--watch-path",
  "--run",
])

/**
 * The parent's runtime flags the child starts with: without those that pick what Node (or Bun)
 * runs. With `node -e "…"` (or `-p`, `--test`, `--watch`) the child would run that code or those
 * tests instead of bundle-child.js – a build started from `node -e` would start another build in its
 * child, and so on without end. Also without the debugger and profiler flags: a second process on
 * the same port fails.
 */
export function childExecArgv(execArgv: readonly string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i]!
    if (/^--(inspect|debug|cpu-prof|heap-prof)/.test(arg)) continue
    if (ENTRY_SHORT_FLAGS.test(arg)) {
      // (`-e`, `-p` and a cluster with them take the code as the next argument)
      if (/[ep]/.test(arg)) i++
      continue
    }
    const eq = arg.indexOf("=")
    const name = eq === -1 ? arg : arg.slice(0, eq)
    if (ENTRY_LONG_FLAGS_WITH_VALUE.has(name)) {
      if (eq === -1) i++
      continue
    }
    if (ENTRY_LONG_FLAGS.has(name)) continue
    out.push(arg)
  }
  return out
}

/**
 * Starts the bundler's child process: it loads the config and plugins while the main process runs
 * the config hooks (see above).
 */
export function startBundleProcess(init: BundlerInit): BundleProcess {
  // (a bundler's process never starts another: if it got here, it ran a build instead of
  // bundle-child.js – it would start builds without end)
  if (process.env.GOATLY_BUNDLE_CHILD === "1")
    throw new Error(
      "The bundler's process (GOATLY_BUNDLE_CHILD=1) started a build: it would start another bundler's process, and so on without end.",
    )
  const child: ChildProcess = fork(childFile, [], {
    cwd: init.directory,
    env: {
      ...process.env,
      ...REPORTER_PROCESS_BRIDGE_ENV,
      GOATLY_BUNDLE_CHILD: "1",
      NODE_ENV: "production",
    },
    execArgv: childExecArgv(process.execArgv),
    serialization: "advanced",
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  })
  const killOnExit = () => child.kill()
  process.once("exit", killOnExit)
  let done: { ssrOutDir?: string; cssCodeSplit: boolean } | undefined
  let failure: Error | undefined
  /** the child's exit code (null: a signal, or it could not be started) */
  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", (code, signal) => {
      process.removeListener("exit", killOnExit)
      resolve(signal ? null : code)
    })
    child.on("error", (e) => {
      failure ??= e
      // (it could not be started: no exit follows)
      if (child.pid === undefined) {
        process.removeListener("exit", killOnExit)
        resolve(null)
      }
    })
  })
  child.on("message", (msg: FromBundler) => {
    if (reporter.receiveChildOutput(msg)) return
    if (msg?.type === "done") done = { ssrOutDir: msg.ssrOutDir, cssCodeSplit: msg.cssCodeSplit }
    else if (msg?.type === "error") failure ??= deserializeError(msg.error)
  })
  const send = (msg: ToBundler) =>
    new Promise<void>((resolve, reject) => child.send(msg, (e) => (e ? reject(e) : resolve())))
  // (a failure to send shows as the child's exit or error)
  send({ type: "init", init }).catch(() => {})
  return {
    async bundle(input) {
      const ended = exited.then(async (code) => {
        if (failure) throw failure
        if (!done)
          throw new Error(
            `The bundler's process (Vite + Rolldown) exited with ${code === null ? "a signal" : `code ${code}`} before the bundles were built.`,
          )
        return done
      })
      await send({ type: "bundle", input }).catch(() => {})
      // once done, the child exits (it frees its memory): waited for, but not forever
      const watchdog = setInterval(() => {
        if (done && child.exitCode === null && child.signalCode === null) {
          clearInterval(watchdog)
          setTimeout(() => child.kill(), EXIT_GRACE_MS).unref()
        }
      }, 100)
      watchdog.unref()
      try {
        return await ended
      } finally {
        clearInterval(watchdog)
      }
    },
    kill() {
      if (child.exitCode === null && child.signalCode === null) child.kill()
    },
  }
}
