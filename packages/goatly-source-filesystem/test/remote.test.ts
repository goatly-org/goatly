import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { createFileNodeFromBuffer } from "../src/create-file-node-from-buffer"
import { createRemoteFileNode } from "../src/create-remote-file-node"
import { createFetcher, limitsFromEnv } from "../src/fetch-remote-file"
import { isWebUri } from "../src/remote-file-names"
import {
  digestOf,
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
    remote({ url: `${url}/loop` }),
    remote({ url: `${url}/no-location` }),
    remote({ url: `${url}/redirect-to?ftp://example.com/file.txt` }),
    remote({ url: `${url.replace("//", "//user:pass@")}/auth/secret.txt?in-url` }),
    // (one that Node's fetch can't send)
    remote({
      url: `${url}/headers/echo.txt?unsendable`,
      httpHeaders: { "x-test": "kept", "Keep-Alive": "timeout=5" },
    }),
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
    // (the content digest is the SHA-256 of the file here, its MD5 there)
    internal: { ...node.internal, owner: undefined, contentDigest: undefined },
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
      // (redirected 10 times, not tried again; a 300 is tried again)
      expect(ourRequests["/loop"]).toHaveLength(11)
      expect(ourRequests["/no-location"]).toEqual([300, 300, 300])
      // (with the htaccess credentials and the URL's)
      expect(ourRequests["/auth/secret.txt"]).toEqual([200, 200])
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
      for (const { node } of ourResults.filter((r) => r.node))
        expect(node.internal.contentDigest).toBe(digestOf(fs.readFileSync(node.absolutePath)))
      const echoes = ourResults.filter((r) => r.node?.base === "echo.txt")
      expect(echoes.map((r) => fs.readFileSync(r.node.absolutePath, "utf8"))).toEqual([
        "from the headers",
        "kept",
      ])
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

  it("keeps credentials out of its errors, and from other hosts", async () => {
    const cache = memoryCache(path.join(tmp, "credentials"))
    const fetchRemoteFile = createFetcher()
    const auth = { htaccess_user: "user", htaccess_pass: "pass" }
    const error = await fetchRemoteFile({ url: `${server.url}/missing.txt`, cache, auth }).catch(
      (e) => e,
    )
    expect(error.message).not.toContain("Basic")
    const inUrl = `${server.url.replace("//", "//user:pass@")}/missing.txt`
    await expect(fetchRemoteFile({ url: inUrl, cache })).rejects.toThrow(
      `Unable to fetch:\n${server.url}/missing.txt\n`,
    )
    // a redirect to the same host keeps them, to another one drops them (as got 11)
    const to = (url: string) => `${server.url}/redirect-to?${encodeURIComponent(url)}`
    await fetchRemoteFile({ url: to("/auth/secret.txt"), cache, auth })
    const other = await startServer()
    try {
      await expect(
        fetchRemoteFile({ url: to(`${other.url}/auth/secret.txt`), cache, auth }),
      ).rejects.toThrow("Response code 401")
      expect(other.log.map((r) => r.headers.authorization)).toEqual([
        undefined,
        undefined,
        undefined,
      ])
    } finally {
      await other.close()
    }
  })

  it("tells the network's reason of a failure", async () => {
    const closed = await startServer()
    await closed.close()
    await expect(
      createFetcher()({ url: closed.url, cache: memoryCache(path.join(tmp, "reason")) }),
    ).rejects.toThrow(/Reason: .*ECONNREFUSED/)
  })

  it("works with a cache that only has a directory, and a download of the same URL elsewhere", async () => {
    const directory = path.join(tmp, "directory-only")
    const url = `${server.url}/files/photo.jpg?directory-only`
    // (as another process, with its own temporary file)
    const files = await Promise.all([
      createFetcher()({ url, cache: { directory } as any }),
      createFetcher()({ url, cache: { directory } as any }),
    ])
    const { body } = server.photo
    expect(files.map((file) => fs.readFileSync(file, "utf8"))).toEqual([body, body])
    expect(server.log.map((r) => r.headers["if-none-match"])).toEqual([undefined, undefined])
  })

  it("needs a cache", async () => {
    await expect(
      createRemoteFileNode({
        url: `${server.url}/files/photo.jpg?no-cache`,
        cache: null as any,
        createNode() {},
        createNodeId: (s: string) => s,
      }),
    ).rejects.toThrow("You must specify either a cache or a directory")
  })

  it("takes the limits from the environment, the defaults for invalid values", () => {
    vi.stubEnv("GATSBY_CONNECTION_TIMEOUT", "0")
    vi.stubEnv("GATSBY_STALL_TIMEOUT", "soon")
    vi.stubEnv("GATSBY_CONCURRENT_DOWNLOAD", "many")
    expect(limitsFromEnv()).toMatchObject({
      connectionTimeout: 0, // (no limit)
      stallTimeout: 30_000,
      concurrent: 50,
    })
    vi.unstubAllEnvs()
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
