import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { Writable } from "node:stream"
import { main } from "../src/offline/cli"

// Running the little-gatsby-devtools CLI in tests: in this process (main() with captured output),
// or as the bin under Node or Bun (needs the built dist/cli.js: `pnpm build` in this package).

export const hasBun = spawnSync("bun", ["--bun", "--version"]).status === 0
export const pkgDir = path.resolve(import.meta.dirname, "..")
export const bin = path.join(pkgDir, "bin/little-gatsby-devtools.js")
/** the bin can run (dist/cli.js and the panel are built); required in CI (it builds first) */
export const built =
  Boolean(process.env.CI) ||
  (fs.existsSync(path.join(pkgDir, "dist/cli.js")) &&
    fs.existsSync(path.join(pkgDir, "dist/client/index.html")))

export interface CliResult {
  code: number | null
  stdout: string
  stderr: string
}

class Collect extends Writable {
  text = ""
  override _write(chunk: Buffer | string, _: string, done: () => void) {
    this.text += String(chunk)
    done()
  }
}

/** main() in this process (no signal handlers) */
export async function cli(args: string[]): Promise<CliResult> {
  const stdout = new Collect()
  const stderr = new Collect()
  const code = await main(args, { stdout, stderr, signals: false })
  return { code, stdout: stdout.text, stderr: stderr.text }
}

export interface RunOptions {
  runtime?: "Node" | "Bun"
  cwd?: string
  /** HOME, the temp dir and devframe's instance registry go below it */
  home?: string
  env?: NodeJS.ProcessEnv
}

/**
 * the environment of a spawned CLI: HOME, TMPDIR and devframe's instances below `home` (on
 * Windows, os.homedir() reads USERPROFILE and os.tmpdir() TEMP / TMP: they are set, too)
 */
export function cliEnv(home: string | undefined, env: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...process.env, ...env }
  if (home) {
    fs.mkdirSync(path.join(home, "tmp"), { recursive: true })
    out.HOME = home
    out.USERPROFILE = home
    out.TMPDIR = path.join(home, "tmp")
    out.TEMP = path.join(home, "tmp")
    out.TMP = path.join(home, "tmp")
    out.DEVFRAME_INSTANCES_DIR = path.join(home, "instances")
  }
  return out
}

/** the command and arguments that run the bin */
export function binCommand(args: string[], runtime: "Node" | "Bun" = "Node"): [string, string[]] {
  return runtime === "Bun" ? ["bun", ["--bun", bin, ...args]] : [process.execPath, [bin, ...args]]
}

/** runs the bin to its exit */
export function runCli(args: string[], options: RunOptions = {}): Promise<CliResult> {
  const [command, argv] = binCommand(args, options.runtime)
  const child = spawn(command, argv, {
    cwd: options.cwd,
    env: cliEnv(options.home, options.env),
    stdio: ["ignore", "pipe", "pipe"],
  })
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", (d) => (stdout += String(d)))
  child.stderr.on("data", (d) => (stderr += String(d)))
  return new Promise((resolve, reject) => {
    child.on("error", reject)
    child.on("close", (code) => resolve({ code, stdout, stderr }))
  })
}
