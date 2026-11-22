import type { ChildProcess } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { stripVTControlCharacters } from "node:util"
import { connectDevframe, type DevframeRpcClient } from "devframe/client"
import type { DatastoreRpc } from "../src/protocol"

export { chromium, newPage, stopProcess } from "../../little-gatsby/test/e2e-helpers"

/** this package */
export const pkgDir = path.resolve(import.meta.dirname, "..")
/** the little-gatsby CLI */
export const coreBin = path.resolve(pkgDir, "../little-gatsby/bin/little-gatsby.js")
/** the DevTools fixture: DevTools() and datastoreInspector() in develop */
export const fixture = path.join(import.meta.dirname, "fixtures/devtools")

/**
 * A copy of test/fixtures/devtools in a temporary directory (sharing its node_modules), so develop
 * writes its .cache there. Remove it with fs.rmSync(dir, { recursive: true }).
 */
export function devtoolsFixtureCopy(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-devtools-site-"))
  for (const entry of fs.readdirSync(fixture)) {
    if (entry === "node_modules" || entry === ".cache" || entry === "public") continue
    fs.cpSync(path.join(fixture, entry), path.join(dir, entry), { recursive: true })
  }
  fs.symlinkSync(
    fs.realpathSync(path.join(fixture, "node_modules")),
    path.join(dir, "node_modules"),
    "dir",
  )
  return dir
}

/** the panel's RPC functions, typed by the contract */
export type Call = <K extends keyof DatastoreRpc>(
  name: K,
  ...args: Parameters<DatastoreRpc[K]>
) => Promise<ReturnType<DatastoreRpc[K]>>

export interface PanelClient {
  client: DevframeRpcClient
  call: Call
}

/**
 * Connects to the Datastore devframe of a develop server as the panel does, without a browser:
 * devframe's client under Node (global fetch and WebSocket; its SSE reads a fetch stream). It
 * resolves the side-car port and SSE path against `location`, the only browser global it needs.
 * The connection descriptor is passed in, so a client of an earlier server is never reused. It
 * resolves once the server trusts the client (before that, shared state reads come back empty).
 */
export async function connectPanel(
  origin: string,
  transport: "websocket" | "sse",
): Promise<PanelClient> {
  const baseURL = `${origin}/__lg-datastore/`
  ;(globalThis as { location?: unknown }).location = new URL(baseURL)
  const response = await fetch(`${baseURL}__connection.json`)
  if (!response.ok) throw new Error(`__connection.json: ${response.status}`)
  const client = await connectDevframe({
    baseURL,
    connectionMeta: await response.json(),
    transport,
    simpleAuth: false,
    callTimeout: 30_000,
  })
  if (!(await client.ensureTrusted(30_000))) throw new Error("the devframe client is not trusted")
  return { client, call: client.call as unknown as Call }
}

/**
 * Waits until develop listens on `port`: its GraphiQL URL is printed. Fails fast when the port is
 * taken (develop would go on with the next port, and the test would talk to another server).
 */
export function waitForDevelop(child: ChildProcess, port: number, name: string) {
  const ready = `http://localhost:${port}/___graphql`
  const inUse = `Port ${port} is in use`
  return new Promise<void>((resolve, reject) => {
    let output = ""
    const done = (error?: Error) => {
      clearTimeout(timer)
      child.stdout!.off("data", onData)
      child.stderr!.off("data", onData)
      child.off("exit", onExit)
      if (error) reject(error)
      else resolve()
    }
    const onData = (d: unknown) => {
      output += stripVTControlCharacters(String(d))
      if (output.includes(inUse)) done(new Error(`${name}: port ${port} is in use:\n${output}`))
      else if (output.includes(ready)) done()
    }
    const onExit = (code: number | null) =>
      done(new Error(`${name} exited with ${code}:\n${output}`))
    const timer = setTimeout(() => done(new Error(`${name} did not start:\n${output}`)), 60_000)
    child.stdout!.on("data", onData)
    child.stderr!.on("data", onData)
    child.on("exit", onExit)
  })
}
