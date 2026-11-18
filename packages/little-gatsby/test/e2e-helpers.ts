import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import type { ChildProcess } from "node:child_process"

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

/**
 * A copy of test/fixtures/redact in a temporary directory (sharing its node_modules) with extra or
 * replaced files, e.g. `{ "src/pages/x.tsx": "…" }`, so a test can build and serve its own site
 * while other test files use the fixture. Remove it with fs.rmSync(dir, { recursive: true }).
 */
export function redactFixtureCopy(files: Record<string, string> = {}): string {
  const fixture = path.join(import.meta.dirname, "fixtures/redact")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-redact-site-"))
  for (const entry of fs.readdirSync(fixture)) {
    if (entry === "node_modules" || entry === ".cache" || entry === "public") continue
    fs.cpSync(path.join(fixture, entry), path.join(dir, entry), { recursive: true })
  }
  fs.symlinkSync(
    fs.realpathSync(path.join(fixture, "node_modules")),
    path.join(dir, "node_modules"),
    "dir",
  )
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  return dir
}
