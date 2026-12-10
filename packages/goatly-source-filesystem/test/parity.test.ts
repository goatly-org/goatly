import { spawnSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createFileNode } from "../src/create-file-node"
import { sourceNodes } from "../src/gatsby-node"
import { createFilePath } from "../src/index"
import { mediaType } from "../src/media-type"
import { prettyBytes } from "../src/pretty-bytes"

/**
 * The same nodes and helpers as gatsby-source-filesystem 5.16 itself (installed for examples/blog),
 * and the same files sourced as its chokidar 3 watcher reports, `ignore` option included.
 */
const blog = path.resolve(import.meta.dirname, "../../../examples/blog/package.json")
const requireFromBlog = createRequire(blog)
const packageDir = (() => {
  try {
    return path.dirname(requireFromBlog.resolve("gatsby-source-filesystem/package.json"))
  } catch {
    return undefined
  }
})()
const requireFromOriginal = packageDir
  ? createRequire(path.join(packageDir, "package.json"))
  : undefined
const original = requireFromOriginal && {
  createFileNode: requireFromOriginal("./create-file-node").createFileNode,
  createFilePath: requireFromOriginal("./create-file-path"),
  mime: requireFromOriginal("mime"),
  prettyBytes: requireFromOriginal("pretty-bytes"),
}
const { ignoreFor } = createRequire(import.meta.url)("./run-original.cjs")

const createNodeId = (input: string) => `id:${input}`
const memoryCache = () => {
  const values = new Map<string, unknown>()
  return {
    get: async (key: string) => values.get(key),
    set: async (key: string, value: unknown) => values.set(key, value),
  }
}
/** the fields that reading a file can change (its access time) */
const withoutAccessTimes = (node: Record<string, any>) => {
  const { atime: _a, atimeMs: _b, accessTime: _c, ...rest } = node
  return rest
}

let tmp: string
let root: string
/** symbolic links are created where the platform allows it (Windows needs a privilege) */
let links = true

function write(relative: string, content: string | Buffer = relative) {
  const file = path.join(root, relative)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "goatly-source-filesystem-")))
  root = path.join(tmp, "root")
  write("a.md", "# A\n")
  write("B.JSON", "{}")
  write("script.js")
  write("README")
  write(".hidden")
  write("archive.tar.gz")
  write("naïve résumé.txt")
  write("empty.txt", "")
  write("big.bin", crypto.randomBytes(100 * 1024))
  write("nested/deeper/x.yaml", "x: 1\n")
  write("nested/clip.mts")
  // not sourced: by the plugin's own rules, and by each kind of `ignore` entry
  write("node_modules/pkg/index.js")
  write(".DS_Store")
  write("yarn.lock")
  write("nested/skip.txt")
  write("ignored-dir/inside.md")
  write("regex-skip.log")
  write("fn-skip.tmp")
  write("notes.draft.md")
  try {
    fs.symlinkSync(path.join(root, "a.md"), path.join(root, "link.md"))
    fs.symlinkSync(path.join(root, "nested"), path.join(root, "linked-dir"), "dir")
  } catch {
    links = false
  }
})

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

describe.skipIf(!original)("gatsby-source-filesystem's nodes", () => {
  const files = () =>
    [
      "a.md",
      "B.JSON",
      "README",
      ".hidden",
      "archive.tar.gz",
      "naïve résumé.txt",
      "empty.txt",
      "big.bin",
      "nested/deeper/x.yaml",
      ...(links ? ["link.md", "linked-dir/clip.mts"] : []),
    ].map((f) => path.join(root, f))

  it("creates the same File nodes, with the MD5 of the content as digest", async () => {
    for (const file of files()) {
      const options = { name: "test", path: root }
      const ours = await createFileNode(file, createNodeId, options, memoryCache())
      const theirs = await original!.createFileNode(file, createNodeId, options, memoryCache())
      expect(withoutAccessTimes(ours), file).toEqual(withoutAccessTimes(theirs))
      expect(Object.keys(ours)).toEqual(Object.keys(theirs))
    }
  })

  it("creates the same File nodes with fastHash and without options", async () => {
    for (const file of files()) {
      for (const options of [{ name: "test", path: root, fastHash: true }, undefined]) {
        const ours = await createFileNode(file, createNodeId, options)
        const theirs = await original!.createFileNode(file, createNodeId, options)
        expect(withoutAccessTimes(ours), file).toEqual(withoutAccessTimes(theirs))
      }
    }
  })

  it("creates the same Directory nodes", async () => {
    for (const dir of [root, path.join(root, "nested"), path.join(root, "nested/deeper")]) {
      const theirs = await original!.createFileNode(dir, createNodeId, { name: "test", path: root })
      const ours = await createFileNode(dir, createNodeId, { name: "test", path: root })
      expect(ours, dir).toEqual(theirs)
    }
  })

  it("gives every extension that mime 3 knows its media type", () => {
    const { mime } = original!
    const extensions = new Set<string>()
    for (const types of ["standard", "other"])
      for (const list of Object.values(requireFromOriginal!(`mime/types/${types}`)) as string[][])
        for (const ext of list) extensions.add(ext.replace(/^\*/, ""))
    expect(extensions.size).toBeGreaterThan(1000)
    for (const ext of [...extensions, "unknown-extension", ""]) {
      const expected = mime.getType(`.${ext}`) || "application/octet-stream"
      expect(mediaType(ext ? `.${ext}` : ""), ext).toBe(expected)
      expect(mediaType(`.${ext.toUpperCase()}`), ext).toBe(
        mime.getType(`.${ext.toUpperCase()}`) || "application/octet-stream",
      )
    }
  })

  it("gives the same prettySize", () => {
    const sizes = [0, 1, 9, 999, 1000, 1001, 1023, 1024, 1500, 9999, 99_999, 999_499, 999_500]
    sizes.push(1e6, 1_234_567, 999_999_999, 2 ** 31, 2 ** 40 + 7, 1e21, 1e27, 1e30)
    for (const size of sizes)
      expect(prettyBytes(size), String(size)).toBe(original!.prettyBytes(size))
  })

  it("gives the same paths with createFilePath", () => {
    const nodes = new Map<string, any>([
      [
        "file-1",
        { id: "file-1", internal: { type: "File" }, relativePath: "src/pages/blog/post.md" },
      ],
      ["file-2", { id: "file-2", internal: { type: "File" }, relativePath: "src/pages/index.md" }],
      [
        "file-3",
        { id: "file-3", internal: { type: "File" }, relativePath: "posts/2024/a b/index.mdx" },
      ],
      ["md-1", { id: "md-1", internal: { type: "MarkdownRemark" }, parent: "file-1" }],
      ["md-2", { id: "md-2", internal: { type: "Mdx" }, parent: "md-1" }],
      [
        "orphan",
        { id: "orphan", internal: { type: "Foo" }, parent: "missing", relativePath: "x.md" },
      ],
    ])
    const getNode = (id: string) => nodes.get(id)
    for (const node of nodes.values())
      for (const args of [
        {},
        { basePath: "src/pages" },
        { basePath: "posts" },
        { basePath: "posts/" },
        { trailingSlash: false },
        { basePath: "src", trailingSlash: false },
      ]) {
        const input = { node, getNode, ...args }
        expect(createFilePath(input), JSON.stringify(args)).toBe(original!.createFilePath(input))
      }
  })
})

describe.skipIf(!original)("sourceNodes", () => {
  /** the nodes that sourceNodes creates, by path */
  async function ours(fastHash: boolean, dir = root) {
    const nodes: any[] = []
    await sourceNodes(
      {
        actions: { createNode: (node) => nodes.push(node), deleteNode() {} },
        getNode: () => undefined,
        createNodeId,
        cache: memoryCache(),
        reporter: {
          info() {},
          error: (e: unknown) => {
            throw e
          },
          panic: (message: string) => {
            throw new Error(message)
          },
        },
      },
      { name: "test", path: dir, fastHash, ignore: ignoreFor(dir) },
    )
    return nodes
  }
  function theirs(fastHash: boolean, dir = root): any[] {
    const result = spawnSync(
      process.execPath,
      [
        path.join(import.meta.dirname, "run-original.cjs"),
        packageDir!,
        dir,
        fastHash ? "fastHash" : "",
      ],
      { encoding: "utf8", maxBuffer: 1 << 26 },
    )
    if (result.status !== 0) throw new Error(`run-original.cjs failed:\n${result.stderr}`)
    return JSON.parse(result.stdout)
  }
  // (a Directory's digest is that of its stats, access time included, which listing it changes)
  const comparable = (nodes: any[]) =>
    nodes
      .map((node) => {
        const rest = withoutAccessTimes(node)
        if (node.internal.type === "Directory")
          return { ...rest, internal: { ...rest.internal, contentDigest: "(stats)" } }
        return rest
      })
      .sort((a, b) => a.absolutePath.localeCompare(b.absolutePath))

  for (const fastHash of [false, true])
    it(`sources the same files and directories as chokidar 3 reports${fastHash ? ", with fastHash" : ""}`, async () => {
      const expected = comparable(theirs(fastHash))
      const actual = comparable(await ours(fastHash))
      expect(actual.map((n) => n.relativePath)).toEqual(expected.map((n) => n.relativePath))
      expect(actual).toEqual(expected)
      // (the ignored files are not there)
      const paths = actual.map((n) => n.relativePath)
      for (const ignored of [
        "node_modules/pkg/index.js",
        ".DS_Store",
        "yarn.lock",
        "nested/skip.txt",
      ])
        expect(paths).not.toContain(ignored)
      for (const ignored of ["ignored-dir", "regex-skip.log", "fn-skip.tmp", "notes.draft.md"])
        expect(paths).not.toContain(ignored)
    })

  it("gives the directory the path that chokidar 3 reports for a path that is not normalized", async () => {
    // (with a trailing separator, which chokidar keeps)
    const dir = `${root}${path.sep}nested${path.sep}..${path.sep}`
    const expected = comparable(theirs(true, dir))
    const actual = comparable(await ours(true, dir))
    const isRoot = (node: any) => node.relativePath === ""
    expect(actual.find(isRoot)?.absolutePath).toBe(expected.find(isRoot)?.absolutePath)
    expect(actual).toEqual(expected)
  })
})
