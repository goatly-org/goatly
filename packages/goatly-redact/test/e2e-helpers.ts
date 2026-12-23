import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"

export {
  freePort,
  chromium,
  newPage,
  stopProcess,
  waitForOutput,
  removeSite,
} from "../../goatly/test/e2e-helpers"
export { execFile } from "../../goatly/test/exec"

/** this package */
export const pkgDir = path.resolve(import.meta.dirname, "..")
/** goatly (the workspace package) */
export const coreDir = path.resolve(pkgDir, "../goatly")
/** the goatly CLI */
export const coreBin = path.join(coreDir, "bin/goatly.js")
/** the Redact fixture: renderer: redact() */
export const fixture = path.join(import.meta.dirname, "fixtures/redact")

/** A file URL of a module of goatly's build output, e.g. `coreDist("node/renderer.js")`. */
const coreDist = (file: string) => pathToFileURL(path.join(coreDir, "dist", file)).href
/** A file URL of a module of this package's build output, e.g. `pkgDist("index.js")`. */
const pkgDist = (file: string) => pathToFileURL(path.join(pkgDir, "dist", file)).href

/**
 * Module code that loads the Redact renderer for a site, as goatly does at bootstrap: its
 * Node hooks (React specifiers → Redact, Redact's files patched on load) apply to everything the
 * script imports afterwards. For scripts run with `node --input-type=module -e` or `bun -e`.
 */
export function useRedactScript(root: string = fixture): string {
  return `import { useRenderer } from ${JSON.stringify(coreDist("node/renderer.js"))}
import { redact } from ${JSON.stringify(pkgDist("index.js"))}
await useRenderer(redact(), ${JSON.stringify(root)})
`
}

/**
 * A copy of test/fixtures/redact in a temporary directory (sharing its node_modules) with extra or
 * replaced files, e.g. `{ "src/pages/x.tsx": "…" }`, so a test can build and serve its own site
 * while other test files use the fixture. Remove it with fs.rmSync(dir, { recursive: true }).
 */
export function redactFixtureCopy(files: Record<string, string> = {}): string {
  // without the renderer option the copy would build with React
  const config = files["gatsby-config.mjs"]
  if (config !== undefined && !/\brenderer\s*:/.test(config))
    throw new Error("redactFixtureCopy: a gatsby-config.mjs of the copy needs renderer: redact()")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-redact-site-"))
  for (const entry of fs.readdirSync(fixture)) {
    if (entry === "node_modules" || entry === ".cache" || entry === "public") continue
    // (a temp module goatly writes next to gatsby-config while another test file runs it in the
    // fixture: it may be gone before it is copied)
    if (/\.goatly-[0-9a-f]{8}-\d+-\d+\.mjs$/.test(entry)) continue
    fs.cpSync(path.join(fixture, entry), path.join(dir, entry), { recursive: true })
  }
  fs.symlinkSync(
    fs.realpathSync(path.join(fixture, "node_modules")),
    path.join(dir, "node_modules"),
    "dir",
  )
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  return dir
}
