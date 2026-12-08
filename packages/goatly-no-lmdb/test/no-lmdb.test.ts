import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { afterAll, describe, expect, it } from "vitest"
import {
  copyStub,
  executable,
  goatlyDir,
  makeNoLmdbSite,
  noLmdbDir,
  noLmdbVersion,
  runtimes,
  siteEnv,
} from "../../goatly/test/no-lmdb-fixture"

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "goatly-no-lmdb-")))
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

const HELP = "\n  See https://www.npmjs.com/package/@goatly/no-lmdb"

/**
 * `<stub> <json>`: what gatsby-core-utils' get-storage does with the stub's open() (`args`), in a
 * process without goatly's hooks. `gatsbyRoot`: sets `__GATSBY.root`, as Gatsby's workers do.
 */
const OPEN_SCRIPT = `const [stub, json] = process.argv.slice(2)
const { args, gatsbyRoot } = JSON.parse(json)
if (gatsbyRoot) globalThis.__GATSBY = { root: gatsbyRoot }
;(async () => {
  try {
    const root = require(stub).open(...args)
    if (root.marker) return console.log(JSON.stringify({ marker: root.marker }))
    const files = root.openDB({ name: "remote-file" })
    await files.put("https://x/f.png", { path: "f.png" })
    const value = files.get("https://x/f.png")
    await root.close()
    console.log(JSON.stringify({ value }))
  } catch (e) {
    console.log(JSON.stringify({ error: { message: e.message, code: e.code } }))
  }
})()
`

const LOAD_SCRIPT = `const stub = require(process.argv[2])
const loaded = Object.keys(require.cache).filter((id) => id !== __filename)
console.log(JSON.stringify({ loaded, keys: Object.keys(stub), marker: stub.__goatlyNoLmdb }))
`

const IMPORT_SCRIPT = `const { open, default: stub } = await import(${JSON.stringify(
  pathToFileURL(path.join(noLmdbDir, "index.cjs")).href,
)})
console.log(JSON.stringify({ open: typeof open, defaultOpen: typeof stub.open }))
`

function script(name: string, code: string) {
  const file = path.join(tmp, name)
  fs.writeFileSync(file, code)
  return file
}

function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value))
}

function link(target: string, at: string) {
  fs.mkdirSync(path.dirname(at), { recursive: true })
  fs.symlinkSync(target, at, "junction")
}

const run = (
  runtime: "node" | "bun",
  file: string,
  args: string[],
  cwd: string,
  env: Record<string, string | undefined> = {},
) => {
  const child = spawnSync(executable(runtime), [file, ...args], {
    cwd,
    encoding: "utf8",
    env: siteEnv(env),
  })
  expect(child.status, child.stderr).toBe(0)
  return JSON.parse(child.stdout.trim().split("\n").at(-1)!)
}

/** the stub's open(...args) with the stub at `stub`, run in `cwd` */
const open = (
  runtime: "node" | "bun",
  stub: string,
  cwd: string,
  args: unknown[],
  options: { gatsbyRoot?: string; env?: Record<string, string> } = {},
) =>
  run(
    runtime,
    script("open.cjs", OPEN_SCRIPT),
    [path.join(stub, "index.cjs"), JSON.stringify({ args, gatsbyRoot: options.gatsbyRoot })],
    cwd,
    options.env,
  )

/** a database path as gatsby-core-utils' getDatabaseDir() gives it */
const dbPath = (name: string) => path.join(tmp, "db", name, ".cache", "data", "gatsby-core-utils")
const coreUtilsOptions = (name: string) => [{ name: "root", path: dbPath(name), compression: true }]
const STORED = { value: { path: "f.png" } }

describe("@goatly/no-lmdb", () => {
  // a site with the stub copied to node_modules/lmdb (npm), and goatly as "gatsby"
  const site = makeNoLmdbSite(path.join(tmp, "site"), { lmdb: "copy-stub" })
  const siteStub = path.join(site, "node_modules", "lmdb")
  // the same behind pnpm's link
  const pnpmSite = path.join(tmp, "pnpm-site")
  const pnpmStub = path.join(
    pnpmSite,
    `node_modules/.pnpm/@goatly+no-lmdb@${noLmdbVersion}/node_modules/@goatly/no-lmdb`,
  )
  copyStub(pnpmStub)
  link(pnpmStub, path.join(pnpmSite, "node_modules/lmdb"))
  link(goatlyDir, path.join(pnpmSite, "node_modules/gatsby"))
  // a stub without goatly anywhere above it
  const lonely = path.join(tmp, "lonely")
  const lonelyStub = path.join(lonely, "node_modules", "lmdb")
  copyStub(lonelyStub)
  // a directory outside the site, with an empty node_modules (from a directory with none above it,
  // e.g. os.tmpdir(), Bun installs the packages it cannot resolve from npm: auto-install)
  const elsewhere = path.join(tmp, "elsewhere")
  fs.mkdirSync(path.join(elsewhere, "node_modules"), { recursive: true })

  for (const runtime of runtimes) {
    it(`loads nothing else when required, and has open() on ${runtime}`, () => {
      const result = run(runtime, script("load.cjs", LOAD_SCRIPT), [siteStub], tmp)
      expect(result).toEqual({
        loaded: [path.join(siteStub, "index.cjs")],
        keys: ["open"],
        marker: 1,
      })
      expect(run(runtime, script("import.mjs", IMPORT_SCRIPT), [], tmp)).toEqual({
        open: "function",
        defaultOpen: "function",
      })
    })

    it(`hands gatsby-core-utils' database to goatly's store on ${runtime}`, () => {
      // from the site (cwd), through goatly's public entry
      expect(open(runtime, siteStub, site, coreUtilsOptions(`site-${runtime}`))).toEqual(STORED)
      expect(fs.existsSync(`${dbPath(`site-${runtime}`)}.sqlite`)).toBe(true)
      // from elsewhere: found from where the stub is installed
      expect(open(runtime, siteStub, elsewhere, coreUtilsOptions(`own-${runtime}`))).toEqual(STORED)
      // from __GATSBY.root, for a stub without goatly next to it
      expect(
        open(runtime, lonelyStub, lonely, coreUtilsOptions(`root-${runtime}`), {
          gatsbyRoot: site,
        }),
      ).toEqual(STORED)
      // a relative __GATSBY.root
      expect(
        open(runtime, lonelyStub, site, coreUtilsOptions(`relative-${runtime}`), {
          gatsbyRoot: ".",
        }),
      ).toEqual(STORED)
      // behind pnpm's link, from elsewhere
      expect(open(runtime, pnpmStub, elsewhere, coreUtilsOptions(`pnpm-${runtime}`))).toEqual(
        STORED,
      )
      // a string path (lmdb's open(path, options))
      expect(open(runtime, siteStub, site, [dbPath(`string-${runtime}`), {}])).toEqual(STORED)
    })

    it(`installs nothing when run from a directory without node_modules on ${runtime}`, () => {
      // (Bun's auto-install: what it cannot resolve from there, it would fetch from npm)
      const nowhere = path.join(tmp, `nowhere-${runtime}`)
      const installCache = path.join(tmp, `install-cache-${runtime}`)
      fs.mkdirSync(nowhere, { recursive: true })
      fs.mkdirSync(installCache, { recursive: true })
      expect(
        open(runtime, siteStub, nowhere, coreUtilsOptions(`nowhere-${runtime}`), {
          env: { BUN_INSTALL_CACHE_DIR: installCache },
        }),
      ).toEqual(STORED)
      expect(fs.readdirSync(installCache)).toEqual([])
    })

    it(`prefers goatly's public entry, and falls back to the layout of goatly 0.1.1 to 0.3.1 on ${runtime}`, () => {
      // a goatly with the public entry: it is the one loaded
      const newer = path.join(tmp, `newer-${runtime}`)
      const newGoatly = path.join(newer, "node_modules", "gatsby")
      writeJson(path.join(newGoatly, "package.json"), {
        name: "goatly",
        version: "9.0.0",
        exports: { "./compat/*": "./dist/compat/*" },
      })
      fs.mkdirSync(path.join(newGoatly, "dist", "compat"), { recursive: true })
      fs.writeFileSync(
        path.join(newGoatly, "dist", "compat", "core-utils-lmdb.js"),
        `exports.getLmdb = () => ({ open: (options) => ({ marker: options.path }) })\n`,
      )
      copyStub(path.join(newer, "node_modules", "lmdb"))
      expect(
        open(runtime, path.join(newer, "node_modules", "lmdb"), newer, [{ path: dbPath("x") }]),
      ).toEqual({
        marker: dbPath("x"),
      })

      // a goatly without the public entry (0.1.1 to 0.3.1): its dist/node/compat/core-utils-lmdb.js
      // (the version is not read on this path; this links the current dist/node, not a release's:
      // the published 0.1.1, 0.1.2, 0.2.0, 0.3.0 and 0.3.1 files were checked by hand, the tests stay offline)
      const old = path.join(tmp, `old-${runtime}`)
      const oldGoatly = path.join(old, "node_modules", "gatsby")
      writeJson(path.join(oldGoatly, "package.json"), {
        name: "goatly",
        version: "0.3.1",
        type: "module",
        exports: { "./compat/*": "./dist/compat/*", "./package.json": "./package.json" },
      })
      link(path.join(goatlyDir, "dist", "node"), path.join(oldGoatly, "dist", "node"))
      copyStub(path.join(old, "node_modules", "lmdb"))
      expect(
        open(
          runtime,
          path.join(old, "node_modules", "lmdb"),
          old,
          coreUtilsOptions(`old-${runtime}`),
        ),
      ).toEqual(STORED)
    })

    it(`says what is wrong on ${runtime}`, () => {
      const error = (message: string) => ({
        error: { message: `@goatly/no-lmdb: ${message}${HELP}`, code: "GOATLY_NO_LMDB" },
      })
      // another package's lmdb (e.g. @parcel/cache's, with a string path)
      const scope = (p: string | undefined) =>
        `lmdb.open(${JSON.stringify(p)}) was called by a package other than gatsby-core-utils, which needs the real lmdb. The site's "lmdb" override applies to every package: replace lmdb only for gatsby-core-utils (npm and Bun: "overrides": { "gatsby-core-utils": { "lmdb": … } }; pnpm: "gatsby-core-utils>lmdb"; Yarn 4: "gatsby-core-utils/lmdb"; Yarn 1: "**/gatsby-core-utils/lmdb"), then reinstall.`
      expect(open(runtime, siteStub, site, ["/x/.parcel-cache", {}])).toEqual(
        error(scope("/x/.parcel-cache")),
      )
      expect(open(runtime, siteStub, site, [{ path: "/x/cache", name: "x" }])).toEqual(
        error(scope("/x/cache")),
      )
      expect(open(runtime, siteStub, site, [])).toEqual(error(scope(undefined)))

      // GOATLY_CORE_UTILS_STORAGE=lmdb
      expect(
        open(runtime, siteStub, site, coreUtilsOptions("flag"), {
          env: { GOATLY_CORE_UTILS_STORAGE: " LMDB " },
        }),
      ).toEqual(
        error(
          `GOATLY_CORE_UTILS_STORAGE=lmdb needs the real lmdb, but gatsby-core-utils gets @goatly/no-lmdb (${siteStub}) from the site's "lmdb" override. Remove the override and reinstall (npm: rm -rf node_modules package-lock.json && npm install), or unset GOATLY_CORE_UTILS_STORAGE.`,
        ),
      )

      // no goatly above the stub
      expect(open(runtime, lonelyStub, lonely, coreUtilsOptions("none"))).toEqual(
        error(
          `gatsby-core-utils' lmdb is replaced by @goatly/no-lmdb, which hands its database to goatly's SQLite store, but goatly (installed as "gatsby" or "goatly") cannot be found from ${lonely} or ${lonelyStub}. Run this from the site's directory, or remove the "lmdb" override and reinstall.`,
        ),
      )

      // the real Gatsby
      const gatsbySite = path.join(tmp, `gatsby-${runtime}`)
      const gatsby = path.join(gatsbySite, "node_modules", "gatsby")
      writeJson(path.join(gatsby, "package.json"), { name: "gatsby", version: "5.16.1" })
      copyStub(path.join(gatsbySite, "node_modules", "lmdb"))
      expect(
        open(
          runtime,
          path.join(gatsbySite, "node_modules", "lmdb"),
          gatsbySite,
          coreUtilsOptions("gatsby"),
        ),
      ).toEqual(
        error(
          `"gatsby" in ${gatsby} is gatsby 5.16.1, not goatly. Gatsby needs the real lmdb: remove the "lmdb" override from the site's package manager config and reinstall.`,
        ),
      )

      // a goatly without the store
      const oldSite = path.join(tmp, `goatly-0.1.0-${runtime}`)
      const oldGoatly = path.join(oldSite, "node_modules", "goatly")
      writeJson(path.join(oldGoatly, "package.json"), { name: "goatly", version: "0.1.0" })
      copyStub(path.join(oldSite, "node_modules", "lmdb"))
      expect(
        open(runtime, path.join(oldSite, "node_modules", "lmdb"), oldSite, coreUtilsOptions("old")),
      ).toEqual(
        error(
          `goatly 0.1.0 (${oldGoatly}) has no SQLite store for gatsby-core-utils: update goatly.`,
        ),
      )
    })
  }

  it("is published without dependencies or install scripts", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(noLmdbDir, "package.json"), "utf8"))
    expect(pkg.name).toBe("@goatly/no-lmdb")
    expect(pkg.files).toEqual(["index.cjs"])
    expect(pkg.exports).toEqual({ ".": "./index.cjs", "./package.json": "./package.json" })
    for (const key of ["dependencies", "optionalDependencies", "peerDependencies", "scripts"])
      expect(pkg[key], key).toBeUndefined()
  })
})
