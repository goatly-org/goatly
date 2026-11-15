import fs from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import pc from "picocolors"
import { reporter } from "../node/reporter"
import { runtimeName } from "../node/utils/runtime"

const HELP = `
${pc.bold("little-gatsby")} – Gatsby compatible static site generator (Vite + Rolldown + React 19)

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
  reporter.verbose(`running on ${runtimeName}`)
  try {
    switch (command) {
      case "build": {
        const { build } = await import("../node/build/index")
        await build({ directory, prefixPaths: !!values["prefix-paths"], verbose })
        process.exit(0)
        break
      }
      case "develop": {
        const { develop } = await import("../node/develop/index")
        await develop({
          directory,
          host: (values.host as string) ?? "localhost",
          port: Number(values.port ?? 8000),
          verbose,
          open: !!values.open,
          prefixPaths: !!values["prefix-paths"],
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
