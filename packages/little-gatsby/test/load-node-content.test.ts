import fs from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, describe, expect, it, vi } from "vitest"
import { loadNodeContent } from "../src/node/node-helpers"
import type { Node } from "../src/node/types"
import { freshState } from "./helpers"

// the real gatsby-source-filesystem installed for the example sites (resolved through the
// symlink so that its own dependencies are found)
const require = createRequire(
  fs.realpathSync(
    fileURLToPath(
      new URL(
        "../../../examples/blog/node_modules/gatsby-source-filesystem/package.json",
        import.meta.url,
      ),
    ),
  ),
)
const sourceFilesystem = require("./index.js")
const { createFileNode } = require("./create-file-node.js")

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lg-load-content-")))
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

const contents: Record<string, Buffer> = {
  "empty.md": Buffer.alloc(0),
  "bom.md": Buffer.from("\uFEFF# Title\r\n\r\nbody\n"),
  "multibyte.md": Buffer.from("äöü € 𝄞 😀 \u0000 end"),
  // invalid UTF-8: stray bytes, overlong, surrogate, beyond U+10FFFF, truncated at the end
  "invalid.md": Buffer.from([
    0x61, 0xff, 0xfe, 0x62, 0xc0, 0xaf, 0xed, 0xa0, 0x80, 0xf4, 0x90, 0x80, 0x80, 0x63, 0xe2, 0x82,
  ]),
}

async function fileNode(name: string): Promise<Node> {
  const file = path.join(tmp, name)
  if (!fs.existsSync(file)) fs.writeFileSync(file, contents[name] ?? `# ${name}\n`)
  const node = await createFileNode(file, (id: string) => id, { path: tmp })
  return { ...node, internal: { ...node.internal, owner: "gatsby-source-filesystem" } }
}

/** a function with the source text of gatsby-source-filesystem's, reading through `fs` */
function lookalike(fs: { readFile: (file: string, encoding: string) => Promise<string> }) {
  const source = Function.prototype.toString.call(sourceFilesystem.loadNodeContent)
  return new Function("fs", `return ${source}`)(fs)
}

describe("loadNodeContent of gatsby-source-filesystem files", () => {
  it("reads small files itself, with the plugin's result", async () => {
    freshState([
      {
        name: "gatsby-source-filesystem",
        module: { loadNodeContent: sourceFilesystem.loadNodeContent },
      },
    ])
    const readFileSync = vi.spyOn(fs, "readFileSync")
    try {
      for (const name of Object.keys(contents)) {
        const node = await fileNode(name)
        // utf8 decoding as the plugin's fs.readFile(path, "utf-8"), the BOM kept
        expect(await loadNodeContent(node)).toBe(await sourceFilesystem.loadNodeContent(node))
        expect(readFileSync).toHaveBeenLastCalledWith(node.absolutePath, "utf8")
      }
    } finally {
      readFileSync.mockRestore()
    }
    expect((await loadNodeContent(await fileNode("bom.md"))).charCodeAt(0)).toBe(0xfeff)
  })

  it("rejects with the plugin's own error", async () => {
    freshState([
      {
        name: "gatsby-source-filesystem",
        module: { loadNodeContent: sourceFilesystem.loadNodeContent },
      },
    ])
    const node = await fileNode("removed.md")
    fs.rmSync(node.absolutePath as string)
    const error = await sourceFilesystem.loadNodeContent(node).catch((e: Error) => e)
    expect(error).toMatchObject({ code: "ENOENT", syscall: "open" })
    await expect(loadNodeContent(node)).rejects.toThrow(error.message)
    await expect(loadNodeContent(node)).rejects.toMatchObject({ code: "ENOENT", syscall: "open" })
  })

  it("leaves everything else to the plugin", async () => {
    const read = vi.fn(async (_file: string, encoding: string) => `plugin (${encoding})`)
    const load = lookalike({ readFile: read })
    freshState([
      { name: "gatsby-source-filesystem", module: { loadNodeContent: load } },
      { name: "other-source", module: { loadNodeContent: load } },
    ])
    const node = await fileNode("post.md")
    expect(await loadNodeContent(node)).toBe("# post.md\n")
    expect(read).not.toHaveBeenCalled()

    const missing = { ...node, absolutePath: path.join(tmp, "missing.md") }
    const big = { ...node, size: 2 * 1024 * 1024 + 1 }
    // not a regular file (a FIFO would block a synchronous read)
    const directory = { ...node, mode: fs.statSync(tmp).mode }
    const other = { ...node, internal: { ...node.internal, owner: "other-source" } }
    for (const n of [missing, big, directory, other])
      expect(await loadNodeContent(n)).toBe("plugin (utf-8)")
    expect(read).toHaveBeenCalledTimes(4)

    // a patched gatsby-source-filesystem
    freshState([
      {
        name: "gatsby-source-filesystem",
        module: { loadNodeContent: (n: Node) => read(n.absolutePath as string, "latin1") },
      },
    ])
    expect(await loadNodeContent(node)).toBe("plugin (latin1)")
  })
})
