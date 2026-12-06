import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { removeSite } from "./e2e-helpers"

/**
 * goatly loads gatsby-config (like gatsby-node and local plugins) from a bundled temp module that it
 * writes next to the file and removes once it is imported. A load that doesn't end must not leave
 * it in the site: a gatsby-config that exits the process (e.g. after printing what to run
 * instead), or a process killed meanwhile.
 */

const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")

describe("e2e: temp modules of a load that didn't end", () => {
  let dir: string
  const tempModules = () => fs.readdirSync(dir).filter((f) => f.includes(".goatly-"))
  const build = () =>
    spawnSync(process.execPath, [bin, "build"], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, EXIT_IN_CONFIG: "1" },
    })

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-temp-modules-"))
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "s", private: true }))
    fs.writeFileSync(
      path.join(dir, "gatsby-config.js"),
      `if (process.env.EXIT_IN_CONFIG) {\n  console.log("not building")\n  process.exit(0)\n}\nmodule.exports = {}\n`,
    )
  })
  afterAll(() => removeSite(dir))

  it("removes the temp module when gatsby-config exits the process", () => {
    const run = build()
    expect(run.status, run.stderr).toBe(0)
    expect(run.stdout).toContain("not building")
    expect(tempModules()).toEqual([])
  })

  it("removes the temp module a killed process left when the file is loaded again", () => {
    // (a process that has ended: its id names no running process)
    const ended = spawnSync(process.execPath, ["-e", ""]).pid
    fs.writeFileSync(
      path.join(dir, `gatsby-config.js.goatly-0123abcd-${ended}-0.mjs`),
      "export {}\n",
    )
    expect(tempModules()).toHaveLength(1)
    const run = build()
    expect(run.status, run.stderr).toBe(0)
    expect(tempModules()).toEqual([])
  })
})
