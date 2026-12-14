import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { binCommand, built, cliEnv, hasBun, runCli } from "./offline-cli-helpers"
import { expectUnchanged, makeSite, scratch, snapshot, type Snapshot } from "./offline-helpers"

// The goatly-devtools bin as a process, under Node and Bun, over a store saved on disk (the
// commands in this process: offline-cli.test.ts). The store is never changed.

const { root, fresh } = scratch("cli-bin")

let site: Awaited<ReturnType<typeof makeSite>>
const watched = new Map<string, Snapshot>()

beforeAll(async () => {
  site = await makeSite(path.join(root, "site"), {
    nodes: 300,
    unpersisted: 20,
    tornLog: true,
    leftovers: true,
  })
  watched.set(site.site, snapshot(site.site))
})

afterEach(() => {
  for (const [target, before] of watched) expectUnchanged(before, target)
})

describe("a reader that goes away (EPIPE: | head)", () => {
  it.runIf(built).each(hasBun ? (["Node", "Bun"] as const) : (["Node"] as const))(
    "the bin exits cleanly when its stdout closes (%s)",
    async (runtime) => {
      for (const args of [
        ["get", site.site, "n51"],
        ["export", site.site],
      ]) {
        const [command, argv] = binCommand(args, runtime)
        const child = spawn(command, argv, {
          env: cliEnv(fresh("home")),
          stdio: ["ignore", "pipe", "pipe"],
        })
        child.stdout.destroy()
        let stderr = ""
        child.stderr.on("data", (d) => (stderr += String(d)))
        expect(await new Promise((resolve) => child.on("close", resolve)), args[0]).toBe(0)
        expect(stderr, args[0]).not.toMatch(/EPIPE|Error|\n\s+at /)
      }
    },
  )
})

describe.runIf(built && hasBun)("CLI with Bun", () => {
  it("runs stats, get and export on a directory (Bun)", async () => {
    const home = fresh("bun-home")
    const options = { runtime: "Bun" as const, home }
    const stats = await runCli(["stats", site.site, "--json"], options)
    expect(stats.code).toBe(0)
    expect(JSON.parse(stats.stdout)).toMatchObject({ nodes: 301, source: { mode: "offline" } })
    const node = await runCli(["get", site.cache, "n51", "--json"], options)
    expect(node.code).toBe(0)
    expect(JSON.parse(node.stdout).value).toMatchObject({ id: "n51", i: 51 })
    const exported = await runCli(["export", site.dir, "--type", "C"], options)
    expect(exported.code).toBe(0)
    expect(JSON.parse(exported.stdout)).toMatchObject({ id: "late" })
    expect((await runCli(["get", site.site, "u0"], options)).code).toBe(1)
    expect(fs.readdirSync(path.join(home, "tmp"))).toEqual([])
  })
})
