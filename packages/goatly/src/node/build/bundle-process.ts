import { fork, type ChildProcess } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { PanicError, REPORTER_PROCESS_BRIDGE_ENV, reporter } from "../reporter"
import { store } from "../redux"
import type { RendererDescriptor } from "../renderer"
import type { ComponentState, Page, Redirect } from "../types"
import { plainData } from "../utils/plain-data"
import { isBun } from "../utils/runtime"
import type { ViteStage } from "../vite/config"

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
 * GOATLY_BUNDLE_IN_CHILD=1|0 bundles in a child process or in the main process; by default a child
 * process bundles on Node for sites of BUNDLE_IN_CHILD_PAGES pages or more (on smaller sites the
 * memory doesn't matter, and the child's start – its config and plugins load again – would make
 * the HTML wait 0.5–1 s longer for the bundles).
 */

/** the pages from which a child process bundles by default */
export const BUNDLE_IN_CHILD_PAGES = 1000

const childFile = path.join(path.dirname(fileURLToPath(import.meta.url)), "bundle-child.js")

/** whether this build bundles in a child process (see above) */
export function shouldBundleInChild(pageCount: number, env: NodeJS.ProcessEnv = process.env) {
  const setting = env.GOATLY_BUNDLE_IN_CHILD?.trim().toLowerCase()
  // (Bun: not yet – its child processes' IPC isn't tested with goatly's messages)
  if (isBun) {
    if (setting === "1" || setting === "true")
      reporter.verbose("GOATLY_BUNDLE_IN_CHILD: not on Bun – bundling in the main process")
    return false
  }
  if (setting === "1" || setting === "true") return true
  if (setting === "0" || setting === "false") return false
  return pageCount >= BUNDLE_IN_CHILD_PAGES
}

/** what the child needs to load the site (sent at once: it loads while the main process goes on) */
export interface BundlerInit {
  directory: string
  prefixPaths?: boolean
  verbose?: boolean
  renderer: RendererDescriptor | null
  cacheRun?: number
}

export type BuildStage = Extract<ViteStage, "build-javascript" | "build-html">
export const BUILD_STAGES: BuildStage[] = ["build-javascript", "build-html"]

/** a stage's Babel settings (see `babelrc.stages` in the store) */
export type BabelStage = { plugins: any[]; presets: any[]; options: Record<string, unknown> }

/** what the child bundles with: the main process's state after its config hooks */
export interface BundleInput {
  /** each stage's aliases and definitions of onCreateWebpackConfig */
  hooks: Record<
    BuildStage,
    { webpackCompat: { alias: Record<string, string>; define: Record<string, string> } }
  >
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
  /** the plain data of each plugin's options, by its place in the flattened plugins */
  pluginOptions: Array<{ name: string; options: unknown }>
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
  | { type: "done"; ssrOutDir?: string }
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
 * The main process's state the child bundles with (after the config hooks, whose results are in
 * `hooks`) and the static query results
 */
export function bundleInput(
  hooks: Record<BuildStage, { webpackCompat: BundleInput["hooks"][BuildStage]["webpackCompat"] }>,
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
      "build-javascript": { webpackCompat: hooks["build-javascript"].webpackCompat },
      "build-html": { webpackCompat: hooks["build-html"].webpackCompat },
    },
    ...(babel.lossy ? {} : { babel: babel.value as Record<string, BabelStage> }),
    pages: [...state.pages.values()].map(({ context: _context, ...page }) => page as Page),
    components: [...state.components.values()].map(({ pages: _pages, ...c }) => c),
    redirects: state.redirects,
    staticQueryResults: [...staticQueryResults],
    pluginOptions: state.flattenedPlugins.map((p) => ({
      name: p.name,
      options: plainData(p.pluginOptions).value,
    })),
  }
}

export interface BundleProcess {
  /** bundles with this input; resolves once the child is done and has exited */
  bundle(input: BundleInput): Promise<{ ssrOutDir?: string }>
  /** stops the child (e.g. the build failed before it was done) */
  kill(): void
}

/** how long (ms) the child may take to exit once it is done */
const EXIT_GRACE_MS = 10_000

/**
 * Starts the bundler's child process: it loads the config and plugins while the main process runs
 * the config hooks (see above).
 */
export function startBundleProcess(init: BundlerInit): BundleProcess {
  const child: ChildProcess = fork(childFile, [], {
    cwd: init.directory,
    env: {
      ...process.env,
      ...REPORTER_PROCESS_BRIDGE_ENV,
      GOATLY_BUNDLE_CHILD: "1",
      NODE_ENV: "production",
    },
    // (not the main process's debugger or profiler flags: a second process on the same port fails)
    execArgv: process.execArgv.filter((a) => !/^--(inspect|debug|cpu-prof|heap-prof)/.test(a)),
    serialization: "advanced",
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  })
  const killOnExit = () => child.kill()
  process.once("exit", killOnExit)
  let done: { ssrOutDir?: string } | undefined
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
    if (msg?.type === "done") done = { ssrOutDir: msg.ssrOutDir }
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
            `The bundler's process (Vite + Rolldown) exited with ${code === null ? "a signal" : `code ${code}`} before the bundles were built. GOATLY_BUNDLE_IN_CHILD=0 bundles in the main process.`,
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
