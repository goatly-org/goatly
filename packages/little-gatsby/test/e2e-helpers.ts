import fs from "node:fs"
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
    const onData = (d: unknown) => {
      output += String(d)
      if (output.includes(text)) {
        clearTimeout(timer)
        resolve()
      }
    }
    child.stdout!.on("data", onData)
    child.stderr!.on("data", (d) => (output += String(d)))
    child.on("exit", (code) => reject(new Error(`${name} exited with ${code}:\n${output}`)))
  })
}

/**
 * Windows can't deliver signals to another process (child.kill() terminates it there): tests send
 * them over an IPC channel instead, as `{ type: "little-gatsby:signal", signal }` (the CLIs handle
 * it like the signal). LITTLE_GATSBY_TEST_IPC_SIGNALS=1 does so on other platforms too.
 */
export const ipcSignals =
  process.platform === "win32" || Boolean(process.env.LITTLE_GATSBY_TEST_IPC_SIGNALS)

/** `stdio: "pipe"`, plus an IPC channel where signals are sent over it (see ipcSignals) */
export const pipeStdio: StdioOptions = ipcSignals ? ["pipe", "pipe", "pipe", "ipc"] : "pipe"

/** sends a signal to a child process: over its IPC channel where there is one (see ipcSignals) */
export function sendSignal(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM") {
  if (ipcSignals && child.connected) child.send({ type: "little-gatsby:signal", signal })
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
