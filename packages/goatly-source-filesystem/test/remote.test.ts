import { execFile } from "node:child_process"
import fs from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { createFileNodeFromBuffer } from "../src/create-file-node-from-buffer"
import { createRemoteFileNode } from "../src/create-remote-file-node"
import { createFetcher, limitsFromEnv, type RemoteFileCache } from "../src/fetch-remote-file"
import { isWebUri } from "../src/remote-file-names"
import { PNG, startServer, type TestServer } from "./remote-server"

/**
 * createRemoteFileNode and createFileNodeFromBuffer: the same nodes, files, errors and requests as
 * gatsby-source-filesystem 5.16's own (installed for examples/blog), and the downloads of the next
 * builds, the limits and the timeouts.
 */
const blog = path.resolve(import.meta.dirname, "../../../examples/blog/package.json")
const packageDir = (() => {
  try {
    return path.dirname(createRequire(blog).resolve("gatsby-source-filesystem/package.json"))
  } catch {
    return undefined
  }
})()

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-source-filesystem-remote-"))
let server: TestServer
beforeAll(async () => {
  server = await startServer()
})
afterAll(async () => {
  await server.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

function memoryCache(directory: string): RemoteFileCache {
  const values = new Map<string, unknown>()
  fs.mkdirSync(directory, { recursive: true })
  return {
    directory,
    get: async (key) => values.get(key),
    set: async (key, value) => values.set(key, value),
  }
}

type Call = { kind: "remote" | "buffer"; args: Record<string, any> }

/** the calls of the comparison (URLs on the test server) */
function calls(url: string): Call[] {
  const remote = (args: Record<string, any>): Call => ({ kind: "remote", args })
  const buffer = (args: Record<string, any>): Call => ({ kind: "buffer", args })
  return [
    remote({ url: `${url}/files/photo.jpg`, parentNodeId: "parent-1" }),
    remote({ url: `${url}/files/no-etag.txt`, name: "renamed", ext: ".md" }),
    remote({ url: `${url}/images/extensionless` }),
    remote({ url: `${url}/files/unknown-type` }),
    remote({ url: `${url}/files/a%20b%C3%A9.txt` }),
    remote({ url: `${url}/files/a:b.txt` }),
    remote({
      url: `${url}/auth/secret.txt`,
      auth: { htaccess_user: "user", htaccess_pass: "pass" },
    }),
    remote({ url: `${url}/headers/echo.txt`, httpHeaders: { "x-test": "from the headers" } }),
    remote({ url: `${url}/flaky.txt` }),
    remote({ url: `${url}/missing.txt` }),
    remote({ url: `${url}/gzip.txt` }),
    remote({ url: `${url}/redirect` }),
    remote({ url: "ftp://example.com/file.txt" }),
    remote({ url: `${url}/files/with space.txt` }),
    buffer({ buffer: PNG.toString("base64") }),
    buffer({
      buffer: Buffer.from("notes").toString("base64"),
      hash: "custom",
      name: "notes",
      ext: ".txt",
    }),
    buffer({ buffer: Buffer.from("no type").toString("base64"), parentNodeId: "parent-2" }),
    buffer({}),
  ]
}

async function runOriginal(cacheDir: string, list: Call[]) {
  const cwd = fs.mkdtempSync(path.join(tmp, "original-cwd-"))
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      path.join(import.meta.dirname, "run-original-remote.cjs"),
      packageDir!,
      cacheDir,
      JSON.stringify(list),
    ],
    { cwd, env: { ...process.env, NODE_ENV: "test" }, maxBuffer: 1 << 26 },
  )
  return JSON.parse(stdout) as any[]
}

async function runOurs(cacheDir: string, list: Call[]) {
  const cache = memoryCache(cacheDir)
  const results: any[] = []
  for (const { kind, args } of list) {
    const plugins: unknown[] = []
    const common = {
      cache,
      createNode: async (_node: unknown, plugin?: unknown) => void plugins.push(plugin),
      createNodeId: (input: string) => `id:${input}`,
    }
    try {
      const node =
        kind === "remote"
          ? await createRemoteFileNode({ ...(args as any), ...common })
          : await createFileNodeFromBuffer({
              ...(args as any),
              ...common,
              buffer: args.buffer === undefined ? undefined : Buffer.from(args.buffer, "base64"),
            })
      results.push(JSON.parse(JSON.stringify({ node, plugins })))
    } catch (error) {
      results.push({
        error: typeof error === "string" ? error : (error as Error).message,
        string: typeof error === "string",
      })
    }
  }
  return results
}

/** a result without what depends on the machine: times, the file's identity, where the cache is */
function comparable(result: any, cacheDir: string) {
  if (result.error) {
    // (the reason of a failed download is the HTTP client's: got's or fetch's)
    const lines = result.error.split("\n")
    return {
      error: lines[0] === "Unable to fetch:" ? lines.slice(0, 2) : result.error,
      string: result.string,
    }
  }
  const { node, plugins } = result
  const inCache = (p: string) =>
    p.split(path.sep).join("/").replace(cacheDir.split(path.sep).join("/"), "<cache>")
  return {
    plugins,
    keys: Object.keys(node),
    internalKeys: Object.keys(node.internal),
    id: inCache(node.id),
    path: inCache(node.absolutePath),
    content: fs.readFileSync(node.absolutePath).toString("base64"),
    ...Object.fromEntries(
      [
        "base",
        "name",
        "ext",
        "extension",
        "size",
        "prettySize",
        "sourceInstanceName",
        "url",
        "hash",
        "parent",
      ].map((key) => [key, node[key]]),
    ),
    internal: { ...node.internal, owner: undefined },
  }
}

describe.skipIf(!packageDir)(
  "gatsby-source-filesystem's createRemoteFileNode and createFileNodeFromBuffer",
  () => {
    it("make the same nodes and files, with the same requests and errors", async () => {
      const list = calls(server.url)
      const theirsDir = path.join(tmp, "theirs")
      server.reset()
      const theirs = await runOriginal(theirsDir, list)
      const theirRequests = server.statuses()
      server.reset()
      const oursDir = path.join(tmp, "ours")
      const ours = await runOurs(oursDir, list)
      const ourRequests = server.statuses()

      expect(ours.map((r) => comparable(r, oursDir))).toEqual(
        theirs.map((r) => comparable(r, theirsDir)),
      )
      // (each failure is tried 3 times, a 404 too)
      expect(ourRequests).toEqual(theirRequests)
      expect(ourRequests["/missing.txt"]).toEqual([404, 404, 404])
      expect(ourRequests["/flaky.txt"]).toEqual([503, 200])
      // the ones that worked, to be sure
      const byBase = Object.fromEntries(
        ours.filter((r) => r.node).map((r) => [r.node.base, r.node]),
      )
      expect(Object.keys(byBase)).toEqual(
        expect.arrayContaining([
          "photo.jpg",
          "renamed.md",
          "extensionless.png",
          "unknown-type",
          "a bé.txt",
          "secret.txt",
          "gzip.txt",
        ]),
      )
      expect(fs.readFileSync(byBase["gzip.txt"].absolutePath, "utf8")).toBe("unzipped")
      expect(fs.readFileSync(byBase["echo.txt"].absolutePath, "utf8")).toBe("from the headers")
    })
  },
)

describe("createRemoteFileNode", () => {
  beforeEach(() => server.reset())

  it("asks for a file again in the next builds, with its ETag", async () => {
    const cache = memoryCache(path.join(tmp, "etag"))
    const url = `${server.url}/files/photo.jpg?etag`
    const build = () => createFetcher().fetchRemoteFile({ url, cache })
    const file = await build()
    expect(fs.readFileSync(file, "utf8")).toBe("photo v1")
    // the next build: not changed
    expect(await build()).toBe(file)
    expect(server.log.map((r) => [r.headers["if-none-match"], r.status])).toEqual([
      [undefined, 200],
      [`"photo-v1"`, 304],
    ])
    expect(fs.readFileSync(file, "utf8")).toBe("photo v1")
    // changed
    server.photo.body = "photo v2"
    server.photo.etag = `"photo-v2"`
    expect(await build()).toBe(file)
    expect(server.log.at(-1)!.status).toBe(200)
    expect(fs.readFileSync(file, "utf8")).toBe("photo v2")
    // (a build that downloads a file asks for it once; one that was answered 304 asks each time,
    // as gatsby-core-utils does)
    const fetcher = createFetcher()
    const fresh = memoryCache(path.join(tmp, "etag-fresh"))
    await fetcher.fetchRemoteFile({ url, cache: fresh })
    await fetcher.fetchRemoteFile({ url, cache: fresh })
    expect(server.log).toHaveLength(4)
  })

  it("downloads as many files at the same time as GATSBY_CONCURRENT_DOWNLOAD allows", async () => {
    const cache = memoryCache(path.join(tmp, "concurrent"))
    const fetcher = createFetcher({ ...limitsFromEnv(), concurrent: 3 })
    const files = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        fetcher.fetchRemoteFile({ url: `${server.url}/slow/${i}.txt`, cache }),
      ),
    )
    const most = Math.max(...files.map((file) => Number(fs.readFileSync(file, "utf8"))))
    expect(most).toBe(3)
  })

  it("tries again when the server stops sending, and when it does not answer", async () => {
    const cache = memoryCache(path.join(tmp, "timeouts"))
    const limits = {
      ...limitsFromEnv(),
      stallTimeout: 100,
      connectionTimeout: 100,
      stallRetries: 2,
    }
    await expect(
      createFetcher(limits).fetchRemoteFile({ url: `${server.url}/stalls.txt`, cache }),
    ).rejects.toThrow(`Failed to download ${server.url}/stalls.txt after 2 attempts`)
    await expect(
      createFetcher(limits).fetchRemoteFile({ url: `${server.url}/never-answers`, cache }),
    ).rejects.toThrow(`Unable to fetch:\n${server.url}/never-answers`)
    expect(server.statuses()).toEqual({ "/stalls.txt": [200, 200], "/never-answers": [0, 0, 0] })
    // (no temporary files left)
    expect(fs.readdirSync(cache.directory)).toEqual(
      expect.not.arrayContaining([expect.stringMatching(/^tmp-/)]),
    )
  })

  it("tries again when the connection is cut during the download", async () => {
    // (as gatsby-source-filesystem does in a build; not in the comparison above, as in a plain
    // Node process with no time between attempts, its got 11 rejects a promise that nothing
    // handles, which stops the process)
    const cache = memoryCache(path.join(tmp, "truncated"))
    await expect(
      createFetcher().fetchRemoteFile({ url: `${server.url}/truncated.bin`, cache }),
    ).rejects.toThrow(`Unable to fetch:\n${server.url}/truncated.bin`)
    expect(server.statuses()).toEqual({ "/truncated.bin": [200, 200, 200] })
  })

  it("checks the URL as valid-url does", () => {
    for (const url of [
      "http://example.com",
      "https://example.com/a%20b.jpg?x=1#y",
      "HTTP://EXAMPLE.COM:8080/",
    ])
      expect(isWebUri(url)).toBe(true)
    for (const url of [
      "",
      "ftp://example.com/a",
      "http://",
      "http:/x",
      "http://example.com/a b",
      "http://example.com/%zz",
      "http://exämple.com/",
      "example.com/a.jpg",
    ])
      expect(isWebUri(url)).toBe(false)
  })
})
