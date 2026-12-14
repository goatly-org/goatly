import fs from "node:fs"
import net from "node:net"
import { createRequire } from "node:module"
import type { ChildProcess, StdioOptions } from "node:child_process"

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
    // (develop moves to the next port when its port is in use, `reporter.warn` in
    // src/node/develop/index.ts: the test would talk to another process's server on it)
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

/**
 * A port for a server that a test starts (develop, serve). Test files run in parallel: each vitest
 * worker takes ports from a range of its own, below the OS's ephemeral range (outgoing connections
 * don't take them), and skips a port in use. A port taken in between shows up as "port in use"
 * (develop: waitForOutput) or as serve's exit.
 */
export async function freePort(): Promise<number> {
  // (more workers would reach Linux's ephemeral range, from 32768)
  if (lastPort >= 32_768) throw new Error(`too many test workers for freePort(): ${pool}`)
  for (; nextPort <= lastPort; nextPort++) if (await isFree(nextPort)) return nextPort++
  throw new Error(`no free port left for test worker ${pool}`)
}

const PORTS = 100
const pool = Number(process.env.VITEST_POOL_ID ?? 1)
let nextPort = 15_000 + pool * PORTS
const lastPort = nextPort + PORTS - 1

/** free on the addresses `localhost` can be (a wildcard listen doesn't see them on macOS) */
const isFree = async (port: number) =>
  (await canListen(port, "127.0.0.1")) && (await canListen(port, "::1"))

function canListen(port: number, host: string) {
  return new Promise<boolean>((resolve) => {
    const server = net.createServer()
    // (no IPv6 on the machine: nothing listens on ::1)
    server.once("error", (e: NodeJS.ErrnoException) =>
      resolve(e.code === "EADDRNOTAVAIL" || e.code === "EAFNOSUPPORT"),
    )
    server.listen(port, host, () => server.close(() => resolve(true)))
  })
}
