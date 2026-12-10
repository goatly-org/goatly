import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { sourceNodes } from "../src/gatsby-node"
import { createIgnoreMatcher } from "../src/ignore"
import { walk } from "../src/walk"

let root: string

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "goatly-source-filesystem-")))
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

const createNodeId = (input: string) => `id:${input}`
const reporter = {
  info() {},
  error: (e: unknown) => {
    throw e
  },
  panic: (message: string) => {
    throw new Error(message)
  },
}

describe("walk", () => {
  it("does not follow a link to a directory that contains it", () => {
    fs.mkdirSync(path.join(root, "a/b"), { recursive: true })
    fs.writeFileSync(path.join(root, "a/b/file.txt"), "x")
    try {
      fs.symlinkSync(root, path.join(root, "a/b/up"), "dir")
    } catch {
      return // (Windows without the privilege to create links)
    }
    const found = walk(root, createIgnoreMatcher([])).map((e) => path.relative(root, e.path))
    expect(found).toEqual(["", "a", path.join("a", "b"), path.join("a", "b", "file.txt")])
  })

  it("reports nothing for a path that does not exist", () => {
    expect(walk(path.join(root, "missing"), createIgnoreMatcher([]))).toEqual([])
  })
})

describe("sourceNodes", () => {
  /** the digests of the File nodes that a sourcing of `dir` with this cache creates */
  async function digests(
    cache: {
      get(key: string): Promise<any>
      set(key: string, value: unknown): Promise<unknown>
    },
    dir = root,
  ) {
    const nodes: any[] = []
    await sourceNodes(
      {
        actions: { createNode: (node) => nodes.push(node), deleteNode() {} },
        getNode: () => undefined,
        createNodeId,
        cache,
        reporter,
      },
      { name: "test", path: dir },
    )
    return Object.fromEntries(
      nodes
        .filter((n) => n.internal.type === "File")
        .map((n) => [n.relativePath, n.internal.contentDigest]),
    )
  }

  it("hashes only the files whose size, modification time or inode changed", async () => {
    const values = new Map<string, unknown>()
    let writes = 0
    const cache = {
      get: async (key: string) => values.get(key),
      set: async (key: string, value: unknown) => {
        writes++
        values.set(key, value)
      },
    }
    const same = path.join(root, "same.txt")
    const grown = path.join(root, "grown.txt")
    // (whole seconds: a Date or a fraction would not set the same mtimeMs again)
    const time = 1_700_000_000
    fs.writeFileSync(same, "aaaa")
    fs.writeFileSync(grown, "aaaa")
    fs.utimesSync(same, time, time)
    const first = await digests(cache)
    // (one cache entry for all files)
    expect(values.size).toBe(1)
    // other content, the same size and modification time: the digest in the cache is kept
    fs.writeFileSync(same, "bbbb")
    fs.utimesSync(same, time, time)
    fs.writeFileSync(grown, "aaaaa")
    const second = await digests(cache)
    expect(second["same.txt"]).toBe(first["same.txt"])
    expect(second["grown.txt"]).not.toBe(first["grown.txt"])
    // nothing changed: the digests are not written again
    const written = writes
    expect(await digests(cache)).toEqual(second)
    expect(writes).toBe(written)
    // without the cache, every file is hashed
    const fresh = await digests({ get: async () => undefined, set: async () => undefined })
    expect(fresh["same.txt"]).not.toBe(first["same.txt"])
  })

  it("keeps the digests of each directory, in the cache that the plugin's instances share", async () => {
    let writes = 0
    const values = new Map<string, unknown>()
    const cache = {
      get: async (key: string) => values.get(key),
      set: async (key: string, value: unknown) => {
        writes++
        values.set(key, value)
      },
    }
    const dirs = ["a", "b"].map((name) => path.join(root, name))
    for (const dir of dirs) {
      fs.mkdirSync(dir)
      fs.writeFileSync(path.join(dir, "file.txt"), dir)
    }
    for (const dir of dirs) await digests(cache, dir)
    const written = writes
    // the next build: nothing changed, so nothing is hashed or written again
    for (const dir of dirs) await digests(cache, dir)
    expect(writes).toBe(written)
  })

  it("stops with the original's message when the path does not exist", async () => {
    await expect(
      sourceNodes(
        {
          actions: { createNode() {}, deleteNode() {} },
          getNode: () => undefined,
          createNodeId,
          cache: { get: async () => undefined, set: async () => undefined },
          reporter,
        },
        { name: "test", path: path.join(root, "missing") },
      ),
    ).rejects.toThrow(
      "The path passed to gatsby-source-filesystem does not exist on your file system",
    )
  })
})
