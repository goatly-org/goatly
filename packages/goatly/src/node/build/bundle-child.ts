import type { ResolvedConfig } from "vite"
import type { BundleInput, BundlerInit, FromBundler, ToBundler, BuildStage } from "./bundle-process"
import type { SharedReactCompilations } from "../vite/react-compiler"

/**
 * The bundler's child process (see bundle-process.ts): loads the site when the main process sends
 * `init`, bundles when it sends `bundle`, then exits – which gives Rolldown's memory back.
 */
function main() {
  // the main process disconnects once it has the result ("done" or "error"), or it is gone (e.g. it
  // failed): nothing (more) to bundle for
  let finished = false
  process.on("disconnect", () => process.exit(finished ? 0 : 1))
  const send = (msg: FromBundler) =>
    new Promise<void>((resolve) => {
      if (!process.connected) return resolve()
      process.send!(msg, undefined, undefined, () => resolve())
    })
  let booted: Promise<void> | undefined
  const fail = async (e: unknown) => {
    const { serializeError } = await import("./bundle-process")
    await send({ type: "error", error: serializeError(e) })
    // (exits once disconnected, see above)
    if (!process.connected) process.exit(1)
  }
  // (listening before anything is awaited: no message is missed)
  process.on("message", (msg: ToBundler) => {
    if (msg?.type === "init") {
      booted = boot(msg.init)
      // (reported when the bundle is asked for)
      booted.catch(() => {})
    } else if (msg?.type === "bundle") {
      void (async () => {
        try {
          if (!booted) throw new Error("the bundler's process got no init message")
          await booted
          const result = await bundle(msg.input)
          const { finishCaches } = await import("../cache")
          finishCaches()
          finished = true
          await send({ type: "done", ...result })
          // (exits once disconnected, see above)
          if (!process.connected) process.exit(0)
        } catch (e) {
          await fail(e)
        }
      })()
    }
  })
}

async function boot(init: BundlerInit) {
  const { reporter } = await import("../reporter")
  // (a panic fails the bundle: the main process reports it)
  reporter.throwOnPanic = true
  const { bootstrapBundler } = await import("../bootstrap")
  await bootstrapBundler(init)
}

async function bundle(input: BundleInput): Promise<{ ssrOutDir?: string; cssCodeSplit: boolean }> {
  const { build: viteBuild, mergeConfig } = await import("vite")
  const { store } = await import("../redux")
  const { createViteConfig } = await import("../vite/config")
  const { BUILD_STAGES } = await import("./bundle-process")
  // the main process's state (the reducers' kind of change: in place)
  const state = store.getState()
  state.pages = new Map(input.pages.map((p) => [p.path, p]))
  state.components = new Map(
    input.components.map((c) => [c.componentPath, { ...c, pages: new Set<string>() }]),
  )
  state.redirects = input.redirects
  if (input.babel) state.babelrc.stages = input.babel
  const { markPreprocessed } = await import("../query/compile")
  markPreprocessed(input.preprocessed)
  const staticResults = new Map(input.staticQueryResults)
  const ctx = {
    command: "build" as const,
    buildHash: "",
    devSSR: false,
    getStaticQueryResult: (hash: string) => staticResults.get(hash),
  }
  // the two builds compile each file with React Compiler once (see createReactCompilerTransform)
  const reactCompilations: SharedReactCompilations = new Map()
  const configFor = (stage: BuildStage) =>
    createViteConfig({
      stage,
      ctx,
      hooks: {
        webpackCompat: input.hooks[stage].webpackCompat,
        babelConfigured: !!input.babel,
      },
      reactCompilations,
    })
  const [clientConfig, ssrConfig] = await Promise.all(BUILD_STAGES.map(configFor))
  // Vite's `build.cssCodeSplit` as the client build used it (also what a Vite plugin made of it):
  // which stylesheets pages link depends on it (see AssetResolver). Read from the resolved config
  // once the build is done: Vite reads it there when it writes the CSS, after every plugin's hooks.
  let resolvedClient: ResolvedConfig | undefined
  const client = mergeConfig(clientConfig!, {
    plugins: [
      {
        name: "goatly:css-code-split",
        configResolved(resolved: ResolvedConfig) {
          resolvedClient = resolved
        },
      },
    ],
  })
  await Promise.all([viteBuild(client), viteBuild(ssrConfig!)])
  const cssCodeSplit =
    (resolvedClient?.environments.client?.build ?? resolvedClient?.build)?.cssCodeSplit ?? true
  // jobs the builds created (e.g. preprocessSource of a file the main process didn't extract
  // queries from): done before the child exits
  const { waitUntilAllJobsComplete } = await import("../actions/jobs")
  await waitUntilAllJobsComplete()
  return { ssrOutDir: ssrConfig!.build?.outDir, cssCodeSplit }
}

if (process.env.GOATLY_BUNDLE_CHILD === "1" && typeof process.send === "function") main()
