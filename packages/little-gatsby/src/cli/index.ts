import fs from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import pc from "picocolors"
import { reporter } from "../node/reporter"
import { runtimeName } from "../node/utils/runtime"

/**
 * The signal a parent process sends over its IPC channel (`{ type: "little-gatsby:signal",
 * signal: "SIGTERM" }`), for platforms that can't deliver signals to another process (Windows).
 */
function ipcSignal(message: unknown): NodeJS.Signals | undefined {
  if (!message || typeof message !== "object") return undefined
  const { type, signal } = message as { type?: unknown; signal?: unknown }
  return type === "little-gatsby:signal" && typeof signal === "string"
    ? (signal as NodeJS.Signals)
    : undefined
}

const HELP = `
${pc.bold("little-gatsby")} – Gatsby compatible static site generator (Vite + Rolldown + React 18/19)

Usage: little-gatsby <command> [options]
       (also available as "gatsby" when installed as an alias)

Commands:
  develop            Start the development server
  build              Build the site for production
  serve              Serve the production build
  clean              Wipe the .cache and public directories
  info               Print environment details for bug reports

Options:
  -H, --host <host>  Host (develop/serve)          [default: localhost]
  -p, --port <port>  Port (develop: 8000, serve: 9000)
      --prefix-paths Build/serve with the configured pathPrefix
      --docker       Build with a .cache laid out for Docker layer caching
                     (the "partitioned" cache layout, see README)
      --verbose      Verbose logging
      --json         Print "info" as JSON
  -o, --open         Open the site in the browser (develop/serve)
  -h, --help         Show help
  -v, --version      Show the version
`

const OPTIONS = {
  host: { type: "string", short: "H" },
  port: { type: "string", short: "p" },
  "prefix-paths": { type: "boolean" },
  verbose: { type: "boolean" },
  open: { type: "boolean", short: "o" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
  json: { type: "boolean" },
  https: { type: "boolean", short: "S" },
  docker: { type: "boolean" },
} as const

const COMMANDS = ["develop", "build", "serve", "clean", "info"]

/** options parseArgs collected although nobody declared them (it runs with `strict: false`) */
export function unknownOptions(values: Record<string, unknown>): string[] {
  return Object.keys(values)
    .filter((name) => !(name in OPTIONS))
    .map((name) => (name.length === 1 ? `-${name}` : `--${name}`))
}

/**
 * `build --docker`: the "partitioned" cache layout, through the variable that already takes
 * precedence over gatsby-config (query worker threads see it too). Returns a warning for another
 * command, which ignores the option.
 */
export function applyDockerOption(
  command: string,
  values: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!values.docker) return undefined
  if (command !== "build") return `--docker only applies to "build". It will be ignored.`
  env.LITTLE_GATSBY_CACHE_LAYOUT = "partitioned"
  return undefined
}

/** the closest command to a mistyped one (at most 2 edits away), for "did you mean" hints */
export function suggestCommand(input: string): string | undefined {
  let best: { command: string; distance: number } | undefined
  for (const command of COMMANDS) {
    const distance = editDistance(input.toLowerCase(), command)
    if (distance <= 2 && (!best || distance < best.distance)) best = { command, distance }
  }
  return best?.command
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const current = [i]
    for (let j = 1; j <= b.length; j++)
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      )
    previous = current
  }
  return previous[b.length]
}

function packageVersion(): string {
  // src/cli/index.ts and dist/cli/index.js are both two directories below the package root
  const file = new URL("../../package.json", import.meta.url)
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")).version
  } catch {
    return "unknown"
  }
}

async function loadReporterModule(directory: string, specifier: string) {
  const { importModule, normalizeModuleExports } = await import("../node/loader/import-module")
  const { resolveModule } = await import("../node/utils/resolver")
  // a package is resolved as `import` resolves it (importModule imports it)
  const resolved =
    specifier.startsWith(".") || path.isAbsolute(specifier)
      ? path.resolve(directory, specifier)
      : resolveModule(specifier, directory)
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
    options: OPTIONS,
  })
  const command = positionals[0]
  if (values.version) {
    console.log(packageVersion())
    process.exit(0)
  }
  if (values.help || !command) {
    console.log(HELP)
    process.exit(command ? 0 : 1)
  }
  if (!COMMANDS.includes(command)) {
    const suggestion = suggestCommand(command)
    console.error(
      `Unknown command "${command}".${suggestion ? ` Did you mean "${suggestion}"?` : ""} Run "little-gatsby --help" for the list of commands.`,
    )
    process.exit(1)
  }
  // as gatsby-cli: plugins read it (e.g. gatsby-plugin-sharp processes images lazily in develop)
  process.env.gatsby_executing_command = command
  for (const option of unknownOptions(values))
    reporter.warn(`Unknown option ${option}. It will be ignored.`)
  const dockerWarning = applyDockerOption(command, values)
  if (dockerWarning) reporter.warn(dockerWarning)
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
        // Windows can't deliver signals to another process (child.kill() terminates it there):
        // a parent with an IPC channel can send { type: "little-gatsby:signal", signal } instead,
        // and the parent going away (its channel closes) stops develop like SIGTERM.
        let server: { close(): Promise<void> } | undefined
        let closing = false
        const onMessage = (message: unknown) => {
          const signal = ipcSignal(message)
          if (signal === "SIGINT" || signal === "SIGTERM") shutdown(signal)
        }
        // (not a second signal: closing already is enough)
        const onDisconnect = () => closing || shutdown("SIGTERM")
        const shutdown = (signal: NodeJS.Signals) => {
          if (!server) {
            process.off("SIGINT", shutdown)
            process.off("SIGTERM", shutdown)
            process.off("message", onMessage)
            process.off("disconnect", onDisconnect)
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
        if (process.send) {
          process.on("message", onMessage)
          process.on("disconnect", onDisconnect)
        }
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
      case "info": {
        const { collectInfo, formatInfo } = await import("../node/info")
        const info = collectInfo(directory)
        process.stdout.write(values.json ? JSON.stringify(info, null, 2) + "\n" : formatInfo(info))
        break
      }
    }
  } catch (e) {
    reporter.panic(e)
  }
}
