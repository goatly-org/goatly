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
const pkgDir = path.resolve(import.meta.dirname, "..")
/** goatly (the workspace package) */
const coreDir = path.resolve(pkgDir, "../goatly")
/** the goatly CLI */
export const coreBin = path.join(coreDir, "bin/goatly.js")
/** the Preact fixture: renderer: preact() */
export const fixture = path.join(import.meta.dirname, "fixtures/preact")

/** A file URL of a module of goatly's build output, e.g. `coreDist("node/renderer.js")`. */
const coreDist = (file: string) => pathToFileURL(path.join(coreDir, "dist", file)).href
/** A file URL of a module of this package's build output, e.g. `pkgDist("index.js")`. */
const pkgDist = (file: string) => pathToFileURL(path.join(pkgDir, "dist", file)).href

/**
 * Module code that loads the Preact renderer for a site, as goatly does at bootstrap: its Node
 * hooks (React specifiers → Preact) apply to everything the script imports afterwards. For scripts
 * run with `node --input-type=module -e` or `bun -e`.
 */
export function usePreactScript(root: string = fixture): string {
  return `import { useRenderer } from ${JSON.stringify(coreDist("node/renderer.js"))}
import { preact } from ${JSON.stringify(pkgDist("index.js"))}
await useRenderer(preact(), ${JSON.stringify(root)})
`
}

/**
 * A copy of test/fixtures/preact in a temporary directory (sharing its node_modules), so a test can
 * change its files (develop's Fast Refresh) while other test files use the fixture. Remove it with
 * removeSite(dir).
 */
export function preactFixtureCopy(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-preact-site-"))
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
  return dir
}
