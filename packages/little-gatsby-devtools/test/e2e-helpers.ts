import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { connectDevframe, type DevframeRpcClient } from "devframe/client"
import type { DatastoreRpc } from "../src/protocol"

export { chromium, newPage, stopProcess, waitForOutput } from "../../little-gatsby/test/e2e-helpers"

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
 * The connection descriptor is passed in, so a client of an earlier server is never reused.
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
  return { client, call: client.call as unknown as Call }
}
