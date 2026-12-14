import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { spawn, type ChildProcess, type StdioOptions } from "node:child_process"

const pkgDir = path.resolve(import.meta.dirname, "..")

/** the CLI of this package (`gatsby` and `goatly`) */
export const bin = path.join(pkgDir, "bin/goatly.js")

/** the kitchen-sink fixture's node_modules: goatly as `gatsby`, React 19 and the plugins it uses */
export const kitchenSinkModules = path.resolve(
  import.meta.dirname,
  "fixtures/kitchen-sink/node_modules",
)

/**
 * The React 18 fixture, and what a copy of its site takes (with createSite's `copy`): not its
 * tsconfig.json, whose paths point into its own node_modules, nor what a build left in it.
 */
export const react18Fixture = {
  dir: path.resolve(import.meta.dirname, "fixtures/react18"),
  entries: [
    "src",
    "static",
    "gatsby-config.mjs",
    "gatsby-ssr.tsx",
    "gatsby-browser.tsx",
    "package.json",
  ],
} as const

/** Playwright is optional (browser tests are skipped without it) */
export const chromium: any = (() => {
  try {
    return createRequire(import.meta.url)("playwright").chromium
  } catch {
    return undefined
  }
})()

export function waitForOutput(child: ChildProcess, text: string, name: string) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${name} did not start:\n${output}`)), 60_000)
    let output = ""
    // (develop moves to the next port when its port is in use: the test would talk to the server
    // of another process on it)
    const inUse = () => {
      if (!/Port \d+ is in use/.test(output)) return false
      clearTimeout(timer)
      reject(new Error(`${name}: its port is in use:\n${output}`))
      return true
    }
    const onData = (d: unknown) => {
      output += String(d)
      if (!inUse() && output.includes(text)) {
        clearTimeout(timer)
        resolve()
      }
    }
    child.stdout!.on("data", onData)
    child.stderr!.on("data", (d) => {
      output += String(d)
      inUse()
    })
    child.on("exit", (code) => reject(new Error(`${name} exited with ${code}:\n${output}`)))
  })
}

/**
 * Windows can't deliver signals to another process (child.kill() terminates it there): tests send
 * them over an IPC channel instead, as `{ type: "goatly:signal", signal }` (the CLIs handle
 * it like the signal). GOATLY_TEST_IPC_SIGNALS=1 does so on other platforms too.
 */
export const ipcSignals =
  process.platform === "win32" || Boolean(process.env.GOATLY_TEST_IPC_SIGNALS)

/** `stdio: "pipe"`, plus an IPC channel where signals are sent over it (see ipcSignals) */
export const pipeStdio: StdioOptions = ipcSignals ? ["pipe", "pipe", "pipe", "ipc"] : "pipe"

/** sends a signal to a child process: over its IPC channel where there is one (see ipcSignals) */
export function sendSignal(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM") {
  if (ipcSignals && child.connected) child.send({ type: "goatly:signal", signal })
  else child.kill(signal)
}

/** Stops a child process and waits until it exited (develop persists its state when it stops). */
export async function stopProcess(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise((resolve) => child.once("exit", resolve))
  sendSignal(child)
  await exited
}

/**
 * A browser page that records console errors (and, with `warnings`, console warnings) and page
 * errors. Vite's own messages and the React DevTools hint are ignored.
 */
export async function newPage(browser: any, options: { warnings?: boolean } = {}) {
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("console", (m: any) => {
    const type = m.type()
    if (type !== "error" && !(options.warnings && type === "warning")) return
    const text = m.text()
    if (text.includes("[vite]") || text.includes("Download the React DevTools")) return
    errors.push(`${type}: ${text}`)
  })
  page.on("pageerror", (e: Error) => errors.push(String(e)))
  return { page, errors }
}

/**
 * Removes a test site. On Windows, a failure to remove it is ignored: a directory can't be removed
 * there while the handles of a process that just exited (a build, develop or serve) are still being
 * released, or while antivirus or the indexer briefly holds a file, and a temp directory left on
 * the machine doesn't change a test's result. Elsewhere a failure fails the test.
 */
export function removeSite(dir: string) {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch (e) {
    if (process.platform !== "win32") throw e
  }
}

/** ports each test process can take (see freePort) */
const PORTS_PER_POOL = 100
const poolId = Number(process.env.VITEST_POOL_ID)
let nextPort = Number.isInteger(poolId) && poolId > 0 ? 15_000 + poolId * PORTS_PER_POOL : 0
const lastPort = nextPort + PORTS_PER_POOL - 1

/** whether a server can listen on `port` (on all interfaces: develop's `localhost` is either) */
function canListen(port: number) {
  return new Promise<number | undefined>((resolve) => {
    const server = net.createServer()
    server.once("error", () => resolve(undefined))
    server.listen(port, () => {
      const { port } = server.address() as net.AddressInfo
      server.close(() => resolve(port))
    })
  })
}

/**
 * A port for a server that a test starts (develop, serve), in place of a fixed one: test files run
 * in parallel, and a fixed port can be another file's, or a server's left over.
 *
 * Each vitest worker (`VITEST_POOL_ID`) takes its ports from a range of its own, so the files that
 * run at the same time never get the same port, and the ports are below the OS's ephemeral range,
 * so an outgoing connection (fetch, the browser) doesn't take one before the server listens. A port
 * a server of another process listens on is skipped. (Without a pool id: a port the OS picks.)
 * Another process can still take the port before the test's server does: serve then exits, and
 * develop says so (waitForOutput fails at once), instead of moving to the next port.
 */
export async function freePort(): Promise<number> {
  if (nextPort === 0) return (await canListen(0))!
  for (; nextPort <= lastPort; nextPort++) if (await canListen(nextPort)) return nextPort++
  throw new Error(`no free port left for test worker ${poolId}`)
}

/** writes files into a directory, by their relative paths; `null` removes one */
export function writeFiles(dir: string, files: Record<string, string | Uint8Array | null>) {
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(dir, file)
    if (content === null) {
      fs.rmSync(target, { force: true })
      continue
    }
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
  }
}

export interface SiteOptions {
  /** files to write, by their path in the site (after `copy`); `null` removes one */
  files?: Record<string, string | Uint8Array | null>
  /**
   * a directory to copy into the site first: the entries named (see react18Fixture), or all of it
   * (then without a node_modules of its own)
   */
  copy?: { readonly dir: string; readonly entries?: readonly string[] }
  /**
   * The site's node_modules: a node_modules directory to link as it (by default the copied
   * fixture's, or else the kitchen-sink fixture's), or "goatly" for one with links to this package
   * as `gatsby` and to its react and react-dom (React 19), which a test can add packages to.
   */
  modules?: string | "goatly"
}

/**
 * A test site in a new temporary directory (`goatly-<name>-*`), for a test to build or develop.
 * Remove it with removeSite.
 */
export function createSite(name: string, options: SiteOptions = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `goatly-${name}-`))
  const { copy } = options
  if (copy)
    for (const entry of copy.entries ?? [""])
      fs.cpSync(path.join(copy.dir, entry), path.join(dir, entry), { recursive: true })
  const modules = path.join(dir, "node_modules")
  if (options.modules === "goatly") {
    fs.mkdirSync(modules)
    fs.symlinkSync(pkgDir, path.join(modules, "gatsby"), "dir")
    for (const pkg of ["react", "react-dom"])
      fs.symlinkSync(
        fs.realpathSync(path.join(pkgDir, "node_modules", pkg)),
        path.join(modules, pkg),
        "dir",
      )
  } else {
    const linked =
      options.modules ??
      (options.copy ? path.join(options.copy.dir, "node_modules") : kitchenSinkModules)
    fs.symlinkSync(fs.realpathSync(linked), modules, "dir")
  }
  writeFiles(dir, options.files ?? {})
  return dir
}

export interface DevelopOptions {
  /** the port (`-p`, e.g. from freePort): the start fails when it is in use */
  port: number
  /** the environment of the process (process.env by default) */
  env?: NodeJS.ProcessEnv
  /** more arguments, after `develop -p <port>` */
  args?: string[]
  /** the CLI to run (this package's by default) */
  bin?: string
  /** gets each chunk of what the process prints to stdout and stderr */
  onOutput?: (text: string) => void
}

/**
 * Starts `goatly develop` in a site and waits until it serves on the port. Stop it with
 * stopProcess (develop persists its state when it stops).
 */
export async function startDevelop(dir: string, options: DevelopOptions): Promise<ChildProcess> {
  const { port, env = process.env, args = [], onOutput } = options
  const child = spawn(
    process.execPath,
    [options.bin ?? bin, "develop", "-p", String(port), ...args],
    { cwd: dir, stdio: pipeStdio, env },
  )
  if (onOutput) {
    child.stdout!.on("data", (d) => onOutput(String(d)))
    child.stderr!.on("data", (d) => onOutput(String(d)))
  }
  const exited = new Promise((resolve) => child.once("exit", resolve))
  try {
    await waitForOutput(child, `:${port}/___graphql`, "dev server")
  } catch (error) {
    // (a server that didn't come up on the port is no use to the test, and must not outlive it:
    // ended at once, it has no state worth persisting)
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    await exited
    throw error
  }
  return child
}
