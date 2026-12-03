import type { BundleInput, BundlerInit, FromBundler, ToBundler, BuildStage } from "./bundle-process"

/**
 * The bundler's child process (see bundle-process.ts): loads the site when the main process sends
 * `init`, bundles when it sends `bundle`, then exits – which gives Rolldown's memory back.
 */
function main() {
  // the main process is gone (e.g. it failed): nothing to bundle for
  let finished = false
  process.on("disconnect", () => {
    if (!finished) process.exit(1)
  })
  const send = (msg: FromBundler) =>
    new Promise<void>((resolve) => {
      if (!process.connected) return resolve()
      process.send!(msg, undefined, undefined, () => resolve())
    })
  let booted: Promise<void> | undefined
  const fail = async (e: unknown) => {
    const { serializeError } = await import("./bundle-process")
    await send({ type: "error", error: serializeError(e) })
    process.exit(1)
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
          process.exit(0)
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

async function bundle(input: BundleInput): Promise<{ ssrOutDir?: string }> {
  const { build: viteBuild } = await import("vite")
  const { store } = await import("../redux")
  const { overlayPlainData } = await import("../utils/plain-data")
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
  // the main process's plugin options over the child's own: their code stays (see overlayPlainData)
  const plugins = state.flattenedPlugins
  if (plugins.length === input.pluginOptions.length)
    store.dispatch({
      type: "SET_SITE_FLATTENED_PLUGINS",
      payload: plugins.map((p, i) => {
        const sent = input.pluginOptions[i]!
        if (sent.name !== p.name) return p
        return {
          ...p,
          pluginOptions: overlayPlainData(p.pluginOptions, sent.options) as typeof p.pluginOptions,
        }
      }),
    })
  const staticResults = new Map(input.staticQueryResults)
  const ctx = {
    command: "build" as const,
    buildHash: "",
    devSSR: false,
    getStaticQueryResult: (hash: string) => staticResults.get(hash),
  }
  const configFor = (stage: BuildStage) =>
    createViteConfig({
      stage,
      ctx,
      hooks: {
        webpackCompat: input.hooks[stage].webpackCompat,
        babelConfigured: !!input.babel,
      },
    })
  const [clientConfig, ssrConfig] = await Promise.all(BUILD_STAGES.map(configFor))
  await Promise.all([viteBuild(clientConfig!), viteBuild(ssrConfig!)])
  return { ssrOutDir: ssrConfig!.build?.outDir }
}

if (process.env.GOATLY_BUNDLE_CHILD === "1" && typeof process.send === "function") main()
