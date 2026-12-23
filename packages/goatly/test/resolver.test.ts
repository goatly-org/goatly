import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { resolveModule } from "../src/node/utils/resolver"

// (native: the OS's real path, as the resolver gives for links, which on Windows expands 8.3 names
// such as RUNNER~1 in TEMP)
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "goatly-resolver-")))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

function write(file: string, content: string) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
  fs.writeFileSync(path.join(root, file), content)
}

write(
  "package.json",
  JSON.stringify({ name: "site", type: "module", imports: { "#local": "./src/local.js" } }),
)
write("src/local.js", "export default 1\n")
write(
  "node_modules/dual/package.json",
  JSON.stringify({
    name: "dual",
    exports: { ".": { import: "./esm.mjs", require: "./cjs.cjs" }, "./sub": "./sub.js" },
  }),
)
for (const f of ["esm.mjs", "cjs.cjs", "sub.js", "hidden.js"]) write(`node_modules/dual/${f}`, "")
write("node_modules/legacy/package.json", JSON.stringify({ name: "legacy", main: "lib/index" }))
write("node_modules/legacy/lib/index.js", "")
// a linked package: resolved to its real path
write("linked-src/package.json", JSON.stringify({ name: "linked", main: "index.js" }))
write("linked-src/index.js", "")
fs.symlinkSync(path.join(root, "linked-src"), path.join(root, "node_modules/linked"), "dir")

describe("resolveModule", () => {
  it("matches the import or require condition", () => {
    expect(resolveModule("dual", root)).toBe(path.join(root, "node_modules/dual/esm.mjs"))
    expect(resolveModule("dual", root, "require")).toBe(
      path.join(root, "node_modules/dual/cjs.cjs"),
    )
    expect(resolveModule("dual/sub", root)).toBe(path.join(root, "node_modules/dual/sub.js"))
  })

  it("respects package exports", () => {
    expect(() => resolveModule("dual/hidden.js", root)).toThrow(/Cannot resolve "dual\/hidden.js"/)
  })

  it("resolves package imports of the directory's package", () => {
    expect(resolveModule("#local", path.join(root, "src"))).toBe(path.join(root, "src/local.js"))
  })

  it("resolves main without an extension and real paths of links", () => {
    expect(resolveModule("legacy", root)).toBe(path.join(root, "node_modules/legacy/lib/index.js"))
    expect(resolveModule("linked", root)).toBe(path.join(root, "linked-src/index.js"))
  })

  it("throws for missing and built-in modules", () => {
    expect(() => resolveModule("missing", root)).toThrow(
      expect.objectContaining({ code: "MODULE_NOT_FOUND" }),
    )
    expect(() => resolveModule("node:fs", root)).toThrow(/built-in module node:fs/)
    expect(() => resolveModule("fs", root)).toThrow(/built-in/)
  })
})
