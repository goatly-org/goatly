import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { setFieldsOnGraphQLNodeType, sourceNodes } from "../src/gatsby-node"
import { createIgnoreMatcher, DEFAULT_IGNORES, type Matcher } from "../src/ignore"
import { walk } from "../src/walk"

/** the watchers that develop starts, closed after each test */
const watchers = vi.hoisted(() => [] as Array<{ close(): Promise<void> }>)
vi.mock("chokidar", async (importOriginal) => {
  const chokidar = await importOriginal<typeof import("chokidar")>()
  return {
    ...chokidar,
    watch: (...args: Parameters<typeof chokidar.watch>) => {
      const watcher = chokidar.watch(...args)
      watchers.push(watcher)
      return watcher
    },
  }
})

let root: string

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "goatly-source-filesystem-")))
})
afterEach(async () => {
  await Promise.all(watchers.splice(0).map((w) => w.close()))
  fs.rmSync(root, { recursive: true, force: true })
})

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

  /** the paths under `root` that a walk with the default ignores and `ignore` finds */
  const found = (ignore: Matcher[] = []) =>
    walk(root, createIgnoreMatcher([...DEFAULT_IGNORES, ...ignore]))
      .slice(1)
      .map((e) => path.relative(root, e.path).replaceAll(path.sep, "/"))

  it("skips editors' temporary files, as chokidar 3", () => {
    for (const name of ["a.md", ".a.md.swp", ".a.md.swx", "a.md~", ".subl1a2.tmp"])
      fs.writeFileSync(path.join(root, name), "x")
    expect(found()).toEqual(["a.md"])
  })

  it.skipIf(process.platform === "win32")(
    "skips files that their owner can't read, as chokidar 3",
    () => {
      fs.writeFileSync(path.join(root, "a.md"), "x")
      fs.writeFileSync(path.join(root, "b.md"), "x", { mode: 0o244 })
      expect(found()).toEqual(["a.md"])
    },
  )

  it.skipIf(process.platform === "win32")(
    "skips FIFOs (gatsby-source-filesystem hangs on them)",
    () => {
      fs.writeFileSync(path.join(root, "a.md"), "x")
      execFileSync("mkfifo", [path.join(root, "fifo")])
      expect(found()).toEqual(["a.md"])
    },
  )

  it("gives the ignore option's functions the lstat, as chokidar 3", () => {
    fs.writeFileSync(path.join(root, "a.md"), "x")
    try {
      fs.symlinkSync(path.join(root, "a.md"), path.join(root, "link.md"))
    } catch {
      return // (Windows without the privilege to create links)
    }
    expect(found([(_p, stats) => !!stats?.isSymbolicLink()])).toEqual(["a.md"])
  })

  it("normalizes the ignore option's paths", () => {
    fs.mkdirSync(path.join(root, "skip"))
    fs.writeFileSync(path.join(root, "skip/a.md"), "x")
    fs.writeFileSync(path.join(root, "b.md"), "x")
    expect(found([`${root}/sub/../skip`])).toEqual(["b.md"])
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

  it("develop: gives a node to a file added while sourcing", async () => {
    vi.stubEnv("gatsby_executing_command", "develop")
    fs.writeFileSync(path.join(root, "a.md"), "x")
    const late = path.join(root, "late.md")
    const created = new Set<string>()
    await sourceNodes(
      {
        actions: { createNode: (node) => created.add(node.absolutePath), deleteNode() {} },
        getNode: () => undefined,
        createNodeId,
        cache: { get: async () => undefined, set: async () => undefined },
        reporter,
      },
      {
        name: "test",
        path: root,
        // (called while the directory is walked, after it was read)
        ignore: [
          (p) => {
            if (p.endsWith("/a.md")) fs.writeFileSync(late, "x")
            return false
          },
        ],
      },
    )
    vi.unstubAllEnvs()
    await vi.waitFor(() => expect(created).toContain(late))
  })

  it("publicURL: fails the query when the file can't be copied (no panic)", () => {
    const { publicURL } = setFieldsOnGraphQLNodeType({
      type: { name: "File" },
      getNodeAndSavePathDependency: () => ({ base: "a.md", absolutePath: path.join(root, "a.md") }),
      store: { getState: () => ({ program: { directory: root } }) },
    }) as any
    expect(() => publicURL.resolve({ id: "x", internal: { contentDigest: "d" } }, {}, {})).toThrow(
      expect.objectContaining({ code: "ENOENT" }),
    )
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
