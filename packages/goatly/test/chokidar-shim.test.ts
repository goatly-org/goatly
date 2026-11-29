import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { afterAll, describe, expect, it } from "vitest"
import { watch } from "../src/node/compat/chokidar-shim"
import { mapWatcherSpecifier, registerGatsbyModuleHooks } from "../src/node/compat/module-hooks"

// the real chokidar 3 (a dependency of gatsby-source-filesystem)
const sourceFilesystem = path.dirname(
  createRequire(path.resolve(import.meta.dirname, "../../../examples/blog/package.json")).resolve(
    "gatsby-source-filesystem/package.json",
  ),
)
const chokidar = createRequire(path.join(sourceFilesystem, "index.js"))("chokidar")

// gatsby-source-filesystem's watcher options
const IGNORED = [
  `**/*.un~`,
  `**/.DS_Store`,
  `**/.gitignore`,
  `**/.npmignore`,
  `**/.babelrc`,
  `**/yarn.lock`,
  `**/bower_components`,
  `**/node_modules`,
  `../**/dist/**`,
  "**/*.draft.md",
]

const root = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-chokidar-"))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
const write = (rel: string, content = "x") => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
  fs.writeFileSync(path.join(root, rel), content)
}
write("a.md")
write("nested/b.md")
write("nested/deeper/c.json")
write("nested/.hidden.md")
write("nested/x.draft.md")
write(".gitignore")
write("node_modules/pkg/index.js")
write("dist/out.js")
fs.mkdirSync(path.join(root, "empty"))
fs.symlinkSync(path.join(root, "nested"), path.join(root, "linked"))

// chokidar 3 uses fsevents on macOS, and its fsevents scan never emits "ready" with
// persistent: false when the tree contains a symlink (it counts two ready calls per followed link
// but only makes one; the second comes from the persistent watcher). Compare with chokidar's
// fs.watch / readdir scan instead, which is what it uses on Linux and Windows.
const NODE_FS = { useFsEvents: false }

type Event = [string, string]
function collect(watcher: any): Promise<Event[]> {
  const events: Event[] = []
  return new Promise((resolve, reject) => {
    watcher.on("add", (p: string) => events.push(["add", p]))
    watcher.on("addDir", (p: string) => events.push(["addDir", p]))
    watcher.on("error", reject)
    watcher.on("ready", () => {
      void watcher.close()
      resolve(events.sort((a, b) => (a[1] + a[0]).localeCompare(b[1] + b[0])))
    })
  })
}

describe("chokidar replacement for builds", () => {
  it("emits the same initial scan as chokidar 3", async () => {
    const expected = await collect(
      chokidar.watch(root, { ignored: IGNORED, persistent: false, ...NODE_FS }),
    )
    const actual = await collect(watch(root, { ignored: IGNORED }))
    expect(actual).toEqual(expected)
    expect(actual.map((e) => path.relative(root, e[1]))).toContain(path.join("linked", "b.md"))
    expect(actual.some((e) => e[1].includes("node_modules"))).toBe(false)
  })

  it("supports cwd, depth, ignoreInitial and function/RegExp matchers like chokidar", async () => {
    for (const options of [
      { cwd: root, ignored: [/deeper/], persistent: false },
      { depth: 0, ignored: (p: string) => p.endsWith(".json"), persistent: false },
      { ignoreInitial: true, persistent: false },
    ]) {
      const input = options.cwd ? "." : root
      const expected = await collect(chokidar.watch(input, { ...options, ...NODE_FS }))
      const actual = await collect(watch(input, options))
      expect(actual).toEqual(expected)
    }
  })

  it("is only used for plugins during builds", () => {
    const plugin = path.join(sourceFilesystem, "gatsby-node.js")
    expect(mapWatcherSpecifier("chokidar", plugin)).toBeUndefined()
    registerGatsbyModuleHooks({ build: true })
    expect(mapWatcherSpecifier("chokidar", plugin)).toMatch(/chokidar-shim\.js$/)
    expect(
      mapWatcherSpecifier(
        "chokidar",
        "/x/node_modules/.pnpm/vite@8.3.8/node_modules/vite/dist/node/index.js",
      ),
    ).toBeUndefined()
    expect(mapWatcherSpecifier("fs", plugin)).toBeUndefined()
  })
})
