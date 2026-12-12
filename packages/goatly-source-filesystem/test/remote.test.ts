import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { createFileNodeFromBuffer } from "../src/create-file-node-from-buffer"
import { createRemoteFileNode } from "../src/create-remote-file-node"
import { createFetcher, limitsFromEnv } from "../src/fetch-remote-file"
import { isWebUri } from "../src/remote-file-names"
import {
  memoryCache,
  originalDir,
  removeSite,
  runCalls,
  runOriginal,
  type Call,
} from "./e2e-helpers"
import { PNG, startServer, type TestServer } from "./remote-server"

/**
 * createRemoteFileNode and createFileNodeFromBuffer: the same nodes, files, errors and requests as
 * gatsby-source-filesystem 5.16's own (installed for examples/blog), and the downloads of the next
 * builds, the limits and the timeouts.
 */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-source-filesystem-remote-"))
let server: TestServer
beforeAll(async () => {
  server = await startServer()
})
afterAll(async () => {
  await server.close()
  removeSite(tmp)
})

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
    // (again: downloaded once)
    remote({ url: `${url}/files/photo.jpg`, parentNodeId: "parent-1" }),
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

/** the original's results, in a child process (its LMDB database in a working directory of its own) */
async function theirs(cacheDir: string, list: Call[]): Promise<any[]> {
  const cwd = fs.mkdtempSync(path.join(tmp, "original-cwd-"))
  return runOriginal("helpers", [cacheDir, JSON.stringify(list)], {
    cwd,
    env: { ...process.env, NODE_ENV: "test" },
  })
}

async function ours(cacheDir: string, list: Call[]): Promise<any[]> {
  const helpers = { createRemoteFileNode, createFileNodeFromBuffer }
  return JSON.parse(JSON.stringify(await runCalls(helpers, memoryCache(cacheDir), list)))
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

describe.skipIf(!originalDir)(
  "gatsby-source-filesystem's createRemoteFileNode and createFileNodeFromBuffer",
  () => {
    it("make the same nodes and files, with the same requests and errors", async () => {
      const list = calls(server.url)
      const theirsDir = path.join(tmp, "theirs")
      server.reset()
      const theirResults = await theirs(theirsDir, list)
      const theirRequests = server.statuses()
      server.reset()
      const oursDir = path.join(tmp, "ours")
      const ourResults = await ours(oursDir, list)
      const ourRequests = server.statuses()

      expect(ourResults.map((r) => comparable(r, oursDir))).toEqual(
        theirResults.map((r) => comparable(r, theirsDir)),
      )
      // (each failure is tried 3 times, a 404 too)
      expect(ourRequests).toEqual(theirRequests)
      expect(ourRequests["/missing.txt"]).toEqual([404, 404, 404])
      expect(ourRequests["/flaky.txt"]).toEqual([503, 200])
      // (asked for twice, downloaded once)
      expect(ourRequests["/files/photo.jpg"]).toEqual([200])
      // the ones that worked, to be sure
      const byBase = Object.fromEntries(
        ourResults.filter((r) => r.node).map((r) => [r.node.base, r.node]),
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
    const build = () => createFetcher()({ url, cache })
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
  })

  it("downloads as many files at the same time as GATSBY_CONCURRENT_DOWNLOAD allows", async () => {
    const cache = memoryCache(path.join(tmp, "concurrent"))
    const fetchRemoteFile = createFetcher({ ...limitsFromEnv(), concurrent: 3 })
    const files = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        fetchRemoteFile({ url: `${server.url}/slow/${i}.txt`, cache }),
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
    await expect(createFetcher(limits)({ url: `${server.url}/stalls.txt`, cache })).rejects.toThrow(
      `Failed to download ${server.url}/stalls.txt after 2 attempts`,
    )
    await expect(
      createFetcher(limits)({ url: `${server.url}/never-answers`, cache }),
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
    await expect(createFetcher()({ url: `${server.url}/truncated.bin`, cache })).rejects.toThrow(
      `Unable to fetch:\n${server.url}/truncated.bin`,
    )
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
