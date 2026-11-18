import fs from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import pc from "picocolors"
import { reporter } from "../node/reporter"
import { runtimeName } from "../node/utils/runtime"

const HELP = `
${pc.bold("little-gatsby")} – Gatsby compatible static site generator (Vite + Rolldown + TanStack Redact)

Usage: little-gatsby <command> [options]
       (also available as "gatsby" when installed as an alias)

Commands:
  develop            Start the development server
  build              Build the site for production
  serve              Serve the production build
  clean              Wipe the .cache and public directories

Options:
  -H, --host <host>  Host (develop/serve)          [default: localhost]
  -p, --port <port>  Port (develop: 8000, serve: 9000)
      --prefix-paths Build/serve with the configured pathPrefix
      --verbose      Verbose logging
  -o, --open         Open the site in the browser (develop/serve)
  -h, --help         Show help
`

async function loadReporterModule(directory: string, specifier: string) {
  const { importModule, normalizeModuleExports } = await import("../node/loader/import-module")
  const { createRequire } = await import("node:module")
  const resolved =
    specifier.startsWith(".") || path.isAbsolute(specifier)
      ? path.resolve(directory, specifier)
      : createRequire(path.join(directory, "package.json")).resolve(specifier)
  const mod = normalizeModuleExports(await importModule(resolved)) as any
  let transports = mod?.default ?? mod
  if (typeof transports === "function") transports = await transports()
  reporter.setTransports(transports)
}

export async function run(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: false,
    options: {
      host: { type: "string", short: "H" },
      port: { type: "string", short: "p" },
      "prefix-paths": { type: "boolean" },
      verbose: { type: "boolean" },
      open: { type: "boolean", short: "o" },
      help: { type: "boolean", short: "h" },
      https: { type: "boolean", short: "S" },
    },
  })
  const command = positionals[0]
  if (values.help || !command) {
    console.log(HELP)
    process.exit(command ? 0 : 1)
  }
  const directory = process.cwd()
  const verbose = !!values.verbose
  if (verbose) reporter.setVerbose(true)
  // LITTLE_GATSBY_REPORTER=./my-reporter.mjs – a module exporting reporter transport(s) (or a
  // function returning them) as default export
  try {
    if (process.env.LITTLE_GATSBY_REPORTER)
      await loadReporterModule(directory, process.env.LITTLE_GATSBY_REPORTER)
  } catch (e) {
    reporter.panic(
      `Could not load the reporter module LITTLE_GATSBY_REPORTER=${process.env.LITTLE_GATSBY_REPORTER}`,
      e,
    )
  }
  reporter.verbose(`running on ${runtimeName}`)
  try {
    switch (command) {
      case "build": {
        const { build } = await import("../node/build/index")
        await build({ directory, prefixPaths: !!values["prefix-paths"], verbose })
        await reporter.flush()
        process.exit(0)
        break
      }
      case "develop": {
        const { develop } = await import("../node/develop/index")
        // Ctrl+C / SIGTERM: persist nodes and caches before exiting (a second one exits right
        // away). Installed before starting, and the server is known from right before the ready
        // message: a signal sent on that message must not meet Node's default handler, which
        // would end the process without persisting. While starting, a signal exits as before.
        let server: { close(): Promise<void> } | undefined
        let closing = false
        const shutdown = (signal: NodeJS.Signals) => {
          if (!server) {
            process.off("SIGINT", shutdown)
            process.off("SIGTERM", shutdown)
            process.kill(process.pid, signal)
            return
          }
          if (closing) process.exit(130)
          closing = true
          const timeout = setTimeout(() => process.exit(0), 60_000)
          timeout.unref()
          server
            .close()
            .catch((e) => reporter.error("Could not shut down the development server", e))
            .finally(async () => {
              await reporter.flush()
              process.exit(0)
            })
        }
        process.on("SIGINT", shutdown)
        process.on("SIGTERM", shutdown)
        await develop({
          directory,
          host: (values.host as string) ?? "localhost",
          port: Number(values.port ?? 8000),
          verbose,
          open: !!values.open,
          prefixPaths: !!values["prefix-paths"],
          onReady: (s) => (server = s),
        })
        break
      }
      case "serve": {
        const { serve } = await import("../node/serve")
        await serve({
          directory,
          host: (values.host as string) ?? "localhost",
          port: Number(values.port ?? 9000),
          prefixPaths: !!values["prefix-paths"],
          open: !!values.open,
        })
        break
      }
      case "clean": {
        for (const dir of [".cache", "public"])
          fs.rmSync(path.join(directory, dir), { recursive: true, force: true })
        reporter.success("Deleted .cache and public directories")
        break
      }
      default:
        console.log(HELP)
        process.exit(1)
    }
  } catch (e) {
    reporter.panic(e)
  }
}
