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
import { applyDockerOption, suggestCommand, unknownOptions } from "../src/cli/index"

const dirs: string[] = []
function tempSite(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-info-"))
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
        dependencies: { gatsby: "npm:little-gatsby@^0.1.0", react: "^19.0.0", lodash: "^4" },
        devDependencies: { "gatsby-plugin-sitemap": "^6.0.0", "@acme/gatsby-theme": "^1" },
      }),
      "node_modules/gatsby/package.json": JSON.stringify({
        name: "little-gatsby",
        version: "0.1.0",
      }),
      "node_modules/react/package.json": JSON.stringify({ name: "react", version: "19.1.0" }),
      "gatsby-config.ts": "export default {}",
      "public/index.html": "<html></html>",
      "public/page-data/index/page-data.json": "{}",
    })
    const info = collectInfo(dir, { LITTLE_GATSBY_SILENT: "1", GATSBY_API_KEY: "secret" })
    expect(info.packages).toEqual([
      {
        name: "gatsby",
        wanted: "npm:little-gatsby@^0.1.0",
        installed: "0.1.0",
        installedAs: "little-gatsby",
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
    expect(info.env).toEqual({ LITTLE_GATSBY_SILENT: "1" })
    expect(info.littleGatsby.version).toMatch(/^\d+\.\d+\.\d+/)

    const text = formatInfo(info)
    expect(text).toContain("gatsby:")
    expect(text).toContain("little-gatsby 0.1.0 (wanted npm:little-gatsby@^0.1.0)")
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

  it("build --docker uses the partitioned cache layout, other commands ignore it", () => {
    const env: NodeJS.ProcessEnv = { LITTLE_GATSBY_CACHE_LAYOUT: "single" }
    expect(applyDockerOption("build", { docker: true }, env)).toBeUndefined()
    expect(env.LITTLE_GATSBY_CACHE_LAYOUT).toBe("partitioned")
    const other: NodeJS.ProcessEnv = {}
    expect(applyDockerOption("develop", { docker: true }, other)).toMatch(/only applies to "build"/)
    expect(other.LITTLE_GATSBY_CACHE_LAYOUT).toBeUndefined()
    const none: NodeJS.ProcessEnv = {}
    expect(applyDockerOption("build", {}, none)).toBeUndefined()
    expect(none).toEqual({})
    expect(unknownOptions({ docker: true })).toEqual([])
  })

  it("lists undeclared options", () => {
    expect(unknownOptions({ port: "1", verbose: true, prot: "1", x: true })).toEqual([
      "--prot",
      "-x",
    ])
  })
})

const bin = fileURLToPath(new URL("../bin/little-gatsby.js", import.meta.url))
const bunInstalled = spawnSync("bun", ["--version"]).status === 0

describe.runIf(bunInstalled)("info with Bun (the built package: run `pnpm build` first)", () => {
  const info = (env: Record<string, string> = {}) => {
    const clean = { ...process.env }
    for (const key of Object.keys(clean))
      if (/^(LITTLE_GATSBY_|BUN_JSC_)|^BUN_OPTIONS$|^NODE_OPTIONS$/.test(key)) delete clean[key]
    return execFileSync("bun", ["--bun", bin, "info"], {
      cwd: tempSite({}),
      encoding: "utf8",
      env: { ...clean, ...env },
    })
  }

  it("Bun keeps JavaScriptCore's heap growth unless LITTLE_GATSBY_HEAP_GROWING_PERCENT is set", () => {
    const plain = info()
    expect(plain).toMatch(/Heap limit: +none – JavaScriptCore's heap growth default/)
    expect(plain).not.toMatch(/LITTLE_GATSBY_RESPAWNED/)
    // the CLI restarts Bun with JSC's settings (read once, when Bun starts)
    const limited = info({ LITTLE_GATSBY_HEAP_GROWING_PERCENT: "50" })
    expect(limited).toMatch(/heap growth 1\.5× \(BUN_JSC_smallHeapGrowthFactor\)/)
    expect(limited).toMatch(/BUN_JSC_minEdenToOldGenerationRatio: +0\.2222/)
    expect(limited).toMatch(/LITTLE_GATSBY_RESPAWNED: +1/)
    // the user's own setting wins
    const own = info({
      LITTLE_GATSBY_HEAP_GROWING_PERCENT: "50",
      BUN_JSC_smallHeapGrowthFactor: "1.8",
    })
    expect(own).toMatch(/heap growth 1\.8×/)
  })
})
