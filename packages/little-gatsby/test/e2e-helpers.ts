import { createRequire } from "node:module"
import net from "node:net"
import type { ChildProcess } from "node:child_process"

/** Playwright is optional (browser tests are skipped without it) */
export const chromium: any = (() => {
  try {
    return createRequire(import.meta.url)("playwright").chromium
  } catch {
    return undefined
  }
})()

/** a free TCP port for a develop server */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo
      server.close(() => resolve(port))
    })
  })
}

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

/** Stops a child process and waits until it exited (develop persists its state when it stops). */
export async function stopProcess(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise((resolve) => child.once("exit", resolve))
  child.kill()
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
