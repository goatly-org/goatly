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
const kitchenSinkModules = path.resolve(import.meta.dirname, "fixtures/kitchen-sink/node_modules")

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
    let output = ""
    // Settles once, and removes what it added: a test that waits for output of one process many
    // times (each hot update) would otherwise keep every earlier wait's listeners on it, each
    // still copying all of the process's output
    const settle = (error?: Error) => {
      clearTimeout(timer)
      child.stdout!.off("data", onStdout)
      child.stderr!.off("data", onStderr)
      child.off("exit", onExit)
      if (error) reject(error)
      else resolve()
    }
    const timer = setTimeout(() => settle(new Error(`${name} did not start:\n${output}`)), 60_000)
    const onStdout = (d: unknown) => {
      output += String(d)
      if (output.includes(text)) settle()
    }
    const onStderr = (d: unknown) => {
      output += String(d)
      // (develop moves to the next port when its port is in use, `reporter.warn` in
      // src/node/develop/index.ts: the test would talk to another process's server on it)
      if (/Port \d+ is in use/.test(output))
        settle(new Error(`${name}: its port is in use:\n${output}`))
    }
    const onExit = (code: number | null) =>
      settle(new Error(`${name} exited with ${code}:\n${output}`))
    child.stdout!.on("data", onStdout)
    child.stderr!.on("data", onStderr)
    child.on("exit", onExit)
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

const PORTS = 100
const pool = Number(process.env.VITEST_POOL_ID ?? 1)
let nextPort = 15_000 + pool * PORTS
const lastPort = nextPort + PORTS - 1
let lastError: string | undefined

/**
 * A port for a server that a test starts (develop, serve). Test files run in parallel: each vitest
 * worker takes ports from a range of its own, below the OS's ephemeral range (outgoing connections
 * don't take them), and skips a port in use. A port taken in between shows up as "port in use"
 * (develop: waitForOutput) or as serve's exit.
 */
export async function freePort(): Promise<number> {
  while (nextPort <= lastPort) {
    const port = nextPort++
    if (await isFree(port)) return port
  }
  throw new Error(`no free port left for test worker ${pool} (last error: ${lastError})`)
}

/** free on the addresses `localhost` can be (a wildcard listen doesn't see them on macOS) */
const isFree = async (port: number) =>
  (await canListen(port, "127.0.0.1")) && (await canListen(port, "::1"))

function canListen(port: number, host: string) {
  return new Promise<boolean>((resolve) => {
    const server = net.createServer()
    // free when the address doesn't exist (no IPv6); any other error (EADDRINUSE, or EACCES for a
    // port Windows reserves): not free
    server.once("error", (e: NodeJS.ErrnoException) => {
      lastError = e.code
      resolve(e.code === "EADDRNOTAVAIL" || e.code === "EAFNOSUPPORT")
    })
    server.listen(port, host, () => server.close(() => resolve(true)))
  })
}

/** writes files into a directory, by their relative paths */
export function writeFiles(dir: string, files: Record<string, string | Uint8Array>) {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
}

export interface SiteOptions {
  /** files to write, by their path in the site (after `copy`) */
  files?: Record<string, string | Uint8Array>
  /** entries of a fixture to copy into the site first (see react18Fixture) */
  copy?: { readonly dir: string; readonly entries: readonly string[] }
  /**
   * The site's node_modules: a node_modules directory to link as it (by default the copied
   * fixture's, or else the kitchen-sink fixture's), or "goatly" for one with links to this package
   * as `gatsby` and to its react and react-dom (React 19), which a test can add packages to.
   */
  modules?: string
}

/**
 * A test site in a new temporary directory (`goatly-<name>-*`), for a test to build or develop.
 * Remove it with removeSite.
 */
export function createSite(name: string, options: SiteOptions = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `goatly-${name}-`))
  const { copy } = options
  if (copy)
    for (const entry of copy.entries)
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
