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
