import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import {
  collectInfo,
  directorySize,
  findInstalledPackage,
  formatBytes,
  formatInfo,
  isGatsbyPackage,
  packageManagerFromUserAgent,
} from "../src/node/info"
import { suggestCommand, unknownOptions } from "../src/cli/index"
import { blogDir, makeNoLmdbSite, noLmdbVersion } from "./no-lmdb-fixture"

const dirs: string[] = []
function tempSite(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-info-"))
  dirs.push(dir)
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe("info", () => {
  it("reports declared and installed packages, API files and directories", () => {
    const dir = tempSite({
      "package.json": JSON.stringify({
        dependencies: { gatsby: "npm:goatly@^0.1.0", react: "^19.0.0", lodash: "^4" },
        devDependencies: { "gatsby-plugin-sitemap": "^6.0.0", "@acme/gatsby-theme": "^1" },
      }),
      "node_modules/gatsby/package.json": JSON.stringify({
        name: "goatly",
        version: "0.1.0",
      }),
      "node_modules/react/package.json": JSON.stringify({ name: "react", version: "19.1.0" }),
      "gatsby-config.ts": "export default {}",
      "public/index.html": "<html></html>",
      "public/page-data/index/page-data.json": "{}",
    })
    const info = collectInfo(dir, { GOATLY_SILENT: "1", GATSBY_API_KEY: "secret" })
    expect(info.packages).toEqual([
      {
        name: "gatsby",
        wanted: "npm:goatly@^0.1.0",
        installed: "0.1.0",
        installedAs: "goatly",
      },
      { name: "react", wanted: "^19.0.0", installed: "19.1.0" },
      { name: "@acme/gatsby-theme", wanted: "^1" },
      { name: "gatsby-plugin-sitemap", wanted: "^6.0.0" },
    ])
    expect(info.site.apiFiles["gatsby-config"]).toBe("gatsby-config.ts")
    expect(info.site.apiFiles["gatsby-node"]).toBeUndefined()
    expect(info.site.cache.exists).toBe(false)
    expect(info.site.public).toMatchObject({ exists: true, files: 2, bytes: 15 })
    // GATSBY_* variables may hold API keys: never reported
    expect(info.env).toEqual({ GOATLY_SILENT: "1" })
    expect(info.goatly.version).toMatch(/^\d+\.\d+\.\d+/)

    const text = formatInfo(info)
    expect(text).toContain("gatsby:")
    expect(text).toContain("goatly 0.1.0 (wanted npm:goatly@^0.1.0)")
    expect(text).toContain("gatsby-plugin-sitemap:")
    expect(text).toContain("not installed (wanted ^6.0.0)")
    expect(text).toContain(".cache:")
    expect(text).not.toContain("secret")
  })

  it("reports Bun's settings and a runtime without a heap limit", () => {
    const info = collectInfo(tempSite({}), {
      BUN_OPTIONS: "--smol",
      BUN_JSC_smallHeapGrowthFactor: "1.5",
      HOME: "/root",
    })
    expect(info.env).toEqual({ BUN_OPTIONS: "--smol", BUN_JSC_smallHeapGrowthFactor: "1.5" })
    const text = formatInfo({
      ...info,
      memory: { ...info.memory, heapLimitMb: undefined, heapLimitSource: "none – on Bun" },
    })
    expect(text).toMatch(/Heap limit: +none – on Bun\n/)
  })

  it("never throws in a directory without a site", () => {
    const dir = tempSite({})
    const info = collectInfo(dir, {})
    expect(info.site.packageJson).toBe(false)
    expect(formatInfo(info)).toContain("package.json:")
  })

  it("caps directory walks", () => {
    const dir = tempSite({ "a.txt": "1", "b.txt": "2", "c/d.txt": "3" })
    expect(directorySize(dir, 2)).toMatchObject({ truncated: true })
    expect(directorySize(dir)).toMatchObject({ files: 3, bytes: 3 })
    expect(directorySize(path.join(dir, "missing")).exists).toBe(false)
  })

  it("finds packages in parent node_modules directories", () => {
    const dir = tempSite({ "node_modules/vite/package.json": '{"name":"vite","version":"7.0.0"}' })
    const nested = path.join(dir, "site")
    fs.mkdirSync(nested)
    expect(findInstalledPackage(nested, "vite")?.version).toBe("7.0.0")
    expect(findInstalledPackage(nested, "nope")).toBeUndefined()
  })

  it("reports what lmdb each gatsby-core-utils gets", () => {
    const dir = makeNoLmdbSite(tempSite({}), { lmdb: "link-stub" })
    const info = collectInfo(dir, {})
    expect(info.coreUtils).toEqual({
      storage: "sqlite",
      nodeModules: true,
      truncated: false,
      copies: [
        {
          version: "4.16.0",
          path: "node_modules/gatsby-core-utils",
          count: 1,
          usesLmdb: true,
          lmdb: { name: "@goatly/no-lmdb", version: noLmdbVersion },
        },
      ],
    })
    const text = formatInfo(info)
    expect(text).toContain("  gatsby-core-utils storage:\n")
    expect(text).toContain(
      "Storage:                  SQLite, .cache/data/gatsby-core-utils.sqlite (default)",
    )
    expect(text).toContain(
      `gatsby-core-utils 4.16.0: lmdb is @goatly/no-lmdb ${noLmdbVersion} – node_modules/gatsby-core-utils\n`,
    )
    // (after Packages)
    expect(text.indexOf("gatsby-core-utils storage:")).toBeGreaterThan(text.indexOf("Packages:"))

    expect(formatInfo(collectInfo(blogDir, {}))).toMatch(
      /gatsby-core-utils 4\.16\.0: +lmdb is lmdb 2\.5\.3 – /,
    )
  })

  it("reports GOATLY_CORE_UTILS_STORAGE, also when it is invalid", () => {
    const lmdb = collectInfo(blogDir, { GOATLY_CORE_UTILS_STORAGE: "lmdb" })
    expect(lmdb.coreUtils).toMatchObject({ storage: "lmdb", value: "lmdb" })
    expect(formatInfo(lmdb)).toContain(
      "lmdb, .cache/data/gatsby-core-utils (GOATLY_CORE_UTILS_STORAGE=lmdb; Node.js only)",
    )
    const sqlite = collectInfo(blogDir, { GOATLY_CORE_UTILS_STORAGE: "SQLite" })
    expect(formatInfo(sqlite)).toContain(
      "SQLite, .cache/data/gatsby-core-utils.sqlite (GOATLY_CORE_UTILS_STORAGE=sqlite)",
    )
    // (a site without node_modules)
    const invalid = collectInfo(tempSite({}), { GOATLY_CORE_UTILS_STORAGE: "true" })
    expect(invalid.coreUtils).toEqual({
      storage: "invalid",
      value: "true",
      nodeModules: false,
      truncated: false,
      copies: [],
    })
    const text = formatInfo(invalid)
    expect(text).toContain('invalid: GOATLY_CORE_UTILS_STORAGE="true" stops build and develop')
    expect(text).toContain("Copies:  none found (no node_modules; Yarn PnP is not inspected)")
  })

  it("groups copies of gatsby-core-utils, and has no section without them", () => {
    const pkg = (name: string, version: string, extra = {}) =>
      JSON.stringify({ name, version, ...extra })
    const dir = tempSite({
      "node_modules/gatsby-core-utils/package.json": pkg("gatsby-core-utils", "3.25.0"),
      "node_modules/gatsby-core-utils/dist/utils/get-lmdb.js": "",
      "node_modules/lmdb/package.json": pkg("lmdb", "2.5.3"),
      "node_modules/a/node_modules/gatsby-core-utils/package.json": pkg(
        "gatsby-core-utils",
        "3.25.0",
      ),
      "node_modules/a/node_modules/gatsby-core-utils/dist/utils/get-lmdb.js": "",
      "node_modules/b/node_modules/gatsby-core-utils/package.json": pkg(
        "gatsby-core-utils",
        "1.0.0",
      ),
      "node_modules/c/node_modules/gatsby-core-utils/package.json": pkg(
        "gatsby-core-utils",
        "4.0.0",
      ),
      "node_modules/c/node_modules/gatsby-core-utils/dist/utils/get-lmdb.js": "",
    })
    const text = formatInfo(collectInfo(dir, {}))
    expect(text).toContain(
      "lmdb is lmdb 2.5.3 – node_modules/a/node_modules/gatsby-core-utils (+1 more)",
    )
    expect(text).toContain(
      "gatsby-core-utils 1.0.0:  no lmdb (gatsby-core-utils before 3.8 does not use it) – node_modules/b/node_modules/gatsby-core-utils",
    )
    expect(text).toContain("gatsby-core-utils 4.0.0:  lmdb is lmdb 2.5.3")

    const empty = tempSite({ "node_modules/react/package.json": pkg("react", "19.0.0") })
    expect(collectInfo(empty, {}).coreUtils).toBeUndefined()
    expect(formatInfo(collectInfo(empty, {}))).not.toContain("gatsby-core-utils")
  })

  it("has small helpers", () => {
    expect(isGatsbyPackage("gatsby-source-filesystem")).toBe(true)
    expect(isGatsbyPackage("@scope/gatsby-plugin-x")).toBe(true)
    expect(isGatsbyPackage("gatsby")).toBe(false)
    expect(packageManagerFromUserAgent("pnpm/10.34.9 npm/? node/v22.22.3 linux x64")).toBe(
      "pnpm 10.34.9",
    )
    expect(packageManagerFromUserAgent(undefined)).toBeUndefined()
    expect(formatBytes(512)).toBe("512 B")
    expect(formatBytes(1536)).toBe("1.5 KB")
    expect(formatBytes(300 * 1048576)).toBe("300 MB")
  })
})

describe("cli diagnostics", () => {
  it("suggests the closest command", () => {
    expect(suggestCommand("biuld")).toBe("build")
    expect(suggestCommand("devlop")).toBe("develop")
    expect(suggestCommand("Serve")).toBe("serve")
    expect(suggestCommand("deploy-to-mars")).toBeUndefined()
  })

  it("lists undeclared options", () => {
    expect(unknownOptions({ port: "1", verbose: true, prot: "1", x: true })).toEqual([
      "--prot",
      "-x",
    ])
  })
})

const bin = fileURLToPath(new URL("../bin/goatly.js", import.meta.url))
const bunInstalled = spawnSync("bun", ["--version"]).status === 0

describe.runIf(bunInstalled)("info with Bun (the built package: run `pnpm build` first)", () => {
  const info = (env: Record<string, string> = {}) => {
    const clean = { ...process.env }
    for (const key of Object.keys(clean))
      if (/^(GOATLY_|BUN_JSC_)|^BUN_OPTIONS$|^NODE_OPTIONS$/.test(key)) delete clean[key]
    return execFileSync("bun", ["--bun", bin, "info"], {
      cwd: tempSite({}),
      encoding: "utf8",
      env: { ...clean, ...env },
    })
  }

  it("Bun: no heap limit, and Bun's settings", () => {
    const out = info({ BUN_JSC_smallHeapGrowthFactor: "1.8" })
    expect(out).toMatch(/Heap limit: +none on Bun \(worker threads have budgets\)\n/)
    expect(out).toMatch(/BUN_JSC_smallHeapGrowthFactor: +1\.8/)
  })
})
