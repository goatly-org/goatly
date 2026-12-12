import { execFile, spawnSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import type { createFileNodeFromBuffer } from "../src/create-file-node-from-buffer"
import type { createRemoteFileNode } from "../src/create-remote-file-node"
import type { RemoteFileCache } from "../src/fetch-remote-file"
import type { PluginOptions, sourceNodes } from "../src/gatsby-node"

export { pipeStdio, removeSite, stopProcess, waitForOutput } from "../../goatly/test/e2e-helpers"

/** gatsby-source-filesystem 5.16 itself, installed for examples/blog (undefined if it is not) */
export const originalDir = (() => {
  try {
    const blog = path.resolve(import.meta.dirname, "../../../examples/blog/package.json")
    return path.dirname(createRequire(blog).resolve("gatsby-source-filesystem/package.json"))
  } catch {
    return undefined
  }
})()

/** the content digest of this package's File nodes: SHA-256, 32 hex characters */
export const digestOf = (content: string | Buffer) =>
  crypto.createHash("sha256").update(content).digest("hex").slice(0, 32)

/** a call of createRemoteFileNode or createFileNodeFromBuffer (a buffer as base64) */
export type Call = { kind: "remote" | "buffer"; args: Record<string, any> }

// what test/run-original.cjs runs the original with: the tests run this package with it too
export const { memoryCache, sourceArgs, sourceOptions, runCalls } = createRequire(import.meta.url)(
  "./run-original.cjs",
) as {
  memoryCache(directory?: string): RemoteFileCache
  sourceArgs(nodes: any[]): Parameters<typeof sourceNodes>[0]
  sourceOptions(root: string): PluginOptions
  runCalls(
    helpers: {
      createRemoteFileNode: typeof createRemoteFileNode
      createFileNodeFromBuffer: typeof createFileNodeFromBuffer
    },
    cache: RemoteFileCache,
    calls: Call[],
  ): Promise<any[]>
}

/**
 * Runs test/run-original.cjs (`sourceNodes` or `helpers`, then its arguments) and gives what it
 * printed. Asynchronous: the test's HTTP server answers meanwhile.
 */
export async function runOriginal(
  command: "sourceNodes" | "helpers",
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<any> {
  const script = path.join(import.meta.dirname, "run-original.cjs")
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [script, command, originalDir!, ...args],
    { ...options, maxBuffer: 1 << 26 },
  )
  return JSON.parse(stdout)
}

const fixture = path.join(import.meta.dirname, "fixtures/site")
const bin = path.resolve(import.meta.dirname, "../../goatly/bin/goatly.js")

/** what the e2e tests run goatly with (Bun where it is installed); `port`: goatly develop's */
export const RUNTIMES = [
  { name: "Node", command: process.execPath, args: [bin], port: 9531, enabled: true },
  {
    name: "Bun",
    command: "bun",
    args: ["--bun", bin],
    port: 9532,
    enabled: spawnSync("bun", ["--version"]).status === 0,
  },
]

/**
 * A copy of the fixture site in a temporary directory, so that the test can change its files, with
 * the fixture's node_modules linked.
 */
export function copyFixture(kind: string): string {
  const site = fs.mkdtempSync(path.join(os.tmpdir(), `goatly-source-filesystem-${kind}-`))
  fs.cpSync(fixture, site, {
    recursive: true,
    filter: (src) => !/[\\/](node_modules|\.cache|public)$/.test(src),
  })
  fs.symlinkSync(
    fs.realpathSync(path.join(fixture, "node_modules")),
    path.join(site, "node_modules"),
    "dir",
  )
  return site
}
