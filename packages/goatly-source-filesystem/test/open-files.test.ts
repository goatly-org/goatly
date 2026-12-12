import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { afterAll, describe, expect, it } from "vitest"

const dist = path.resolve(import.meta.dirname, "../dist")
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-source-filesystem-open-files-"))
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

// (a shell's ulimit: not on Windows)
describe.skipIf(process.platform === "win32")("createFileNode and loadNodeContent", () => {
  it("wait when too many files are open (as gatsby-source-filesystem's graceful-fs)", () => {
    const files = Array.from({ length: 1000 }, (_, i) => path.join(dir, `${i}.txt`))
    for (const file of files) fs.writeFileSync(file, file)
    const script = `
const { createFileNode } = await import(${JSON.stringify(pathToFileURL(path.join(dist, "create-file-node.js")).href)})
const { loadNodeContent } = await import(${JSON.stringify(pathToFileURL(path.join(dist, "index.js")).href)})
const files = ${JSON.stringify(files)}
const nodes = await Promise.all(files.map((file) => createFileNode(file, (s) => s)))
const contents = await Promise.all(nodes.map((node) => loadNodeContent(node)))
console.log(contents.filter((content, i) => content === files[i]).length)`
    const stdout = execFileSync(
      "sh",
      ["-c", `ulimit -n 128 && exec "$0" --input-type=module -e "$1"`, process.execPath, script],
      { encoding: "utf8" },
    )
    expect(stdout.trim()).toBe(String(files.length))
  })
})
