import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, describe, expect, it } from "vitest"
import { execFile } from "./exec"

// `goatly info` run by the CLI on Bun (the functions it uses: info.test.ts)

const site = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-info-"))
afterAll(() => fs.rmSync(site, { recursive: true, force: true }))

const bin = fileURLToPath(new URL("../bin/goatly.js", import.meta.url))
const bunInstalled = spawnSync("bun", ["--version"]).status === 0

describe.runIf(bunInstalled)("info with Bun (the built package: run `pnpm build` first)", () => {
  const info = (env: Record<string, string> = {}) => {
    const clean = { ...process.env }
    for (const key of Object.keys(clean))
      if (/^(GOATLY_|BUN_JSC_)|^BUN_OPTIONS$|^NODE_OPTIONS$/.test(key)) delete clean[key]
    return execFile("bun", ["--bun", bin, "info"], {
      cwd: site,
      env: { ...clean, ...env },
    })
  }

  it("Bun: no heap limit, and Bun's settings", () => {
    const out = info({ BUN_JSC_smallHeapGrowthFactor: "1.8" })
    expect(out).toMatch(/Heap limit: +none on Bun \(worker threads have budgets\)\n/)
    expect(out).toMatch(/BUN_JSC_smallHeapGrowthFactor: +1\.8/)
  })
})
