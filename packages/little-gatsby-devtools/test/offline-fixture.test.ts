import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import type { NodesPage, Summary } from "../src/protocol"
import { coreBin, devtoolsFixtureCopy } from "./e2e-helpers"
import { built, cli, runCli } from "./offline-cli-helpers"
import { expectUnchanged, scratch, snapshot, type Snapshot } from "./offline-helpers"

// The CLI over the store a real `little-gatsby build` of test/fixtures/devtools saved: the site and
// its .cache open, every value reads, and nodes come back as the fixture's gatsby-node made them.
// The build's files are never changed.

const { root } = scratch("fixture")
let site: string
let cache: string
const watched = new Map<string, Snapshot>()
const run = cli
const json = <T>(result: { stdout: string }) => JSON.parse(result.stdout) as T

beforeAll(() => {
  site = devtoolsFixtureCopy()
  const env = { ...process.env }
  delete env.DATASTORE
  const build = spawnSync(process.execPath, [coreBin, "build"], {
    cwd: site,
    env,
    encoding: "utf8",
  })
  expect(build.status, `${build.stdout}\n${build.stderr}`).toBe(0)
  cache = path.join(site, ".cache")
  watched.set(cache, snapshot(cache))
})

afterAll(() => {
  if (site) fs.rmSync(site, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

afterEach(() => {
  for (const [target, before] of watched) expectUnchanged(before, target)
})

describe("a store saved by little-gatsby build", () => {
  it("opens the site with its counts and where it comes from", async () => {
    const summary = json<Summary>(await run(["stats", site, "--json"]))
    const counts = Object.fromEntries(summary.types.map((row) => [row.type, row.count]))
    expect(counts).toMatchObject({ Thing: 1234, Parent: 1, Child: 3, Long: 1, Values: 1 })
    const core = JSON.parse(
      fs.readFileSync(
        path.resolve(import.meta.dirname, "../../little-gatsby/package.json"),
        "utf8",
      ),
    )
    // (a completed build marks its persisted nodes in .cache/data/nodes-generation)
    expect(fs.existsSync(path.join(cache, "data", "nodes-generation"))).toBe(true)
    expect(summary.source).toMatchObject({
      mode: "offline",
      input: site,
      location: path.join(cache, "data", "logfile"),
      writerVersion: core.version,
      buildPersisted: true,
      unpersistedBytes: 0,
      notes: [],
    })
    const human = (await run(["stats", site])).stdout
    expect(human).toMatch(/saved by\s+a completed build\n/)
    expect(human).toMatch(/unpersisted\s+none\n/)
  })

  it("reads every value (export)", async () => {
    const result = await run(["export", site])
    expect(result).toMatchObject({ code: 0, stderr: "" })
    const lines = result.stdout.trimEnd().split("\n")
    expect(lines.length).toBeGreaterThan(1240)
    expect(lines.filter((line) => line.includes('"$error"'))).toEqual([])
  })

  it("reads the fixture's nodes through the .cache", async () => {
    const target = cache
    const [parentId] = json<NodesPage>(
      await run(["nodes", target, "--type", "Parent", "--json"]),
    ).rows.map((row) => row.id)
    const parent = json<Record<string, any>>(await run(["get", target, parentId!, "--json"]))
    expect(parent).toMatchObject({ type: "Parent", childrenTotal: 3, parent: null })
    expect(parent.digest).toBe(parent.contentDigest)
    for (const child of parent.children)
      expect(child).toMatchObject({ exists: true, type: "Child", parentMatches: true })

    const values = json<NodesPage>(await run(["nodes", target, "--type", "Values", "--json"]))
    const value = json<{ value: Record<string, unknown> }>(
      await run(["get", target, values.rows[0]!.id, "--json"]),
    ).value
    expect(value).toMatchObject({
      label: "Values",
      big: "12345678901234567890",
      map: { a: 1, b: { nested: true } },
      set: ["x", "y"],
      bytes: Buffer.from([1, 2, 3, 250]).toString("base64"),
    })
    const text = json<{ value: string }>(
      await run(["get", target, (await longId(target))!, "--path", "text", "--json"]),
    )
    expect(text.value).toBe("0123456789".repeat(500))

    const things = json<NodesPage>(
      await run(["nodes", target, "--type", "Thing", "--offset", "41", "--limit", "1", "--json"]),
    )
    const thing = json<{ value: { title: string; index: number } }>(
      await run(["get", target, things.rows[0]!.id, "--json"]),
    )
    expect(thing.value).toMatchObject({ title: "Thing 42", index: 42 })
  })

  it.runIf(built)("exports every node with the bin", async () => {
    const result = await runCli(["export", site, "--type", "Thing"], {
      home: path.join(root, "home"),
    })
    expect(result.code).toBe(0)
    const lines = result.stdout.trimEnd().split("\n")
    expect(lines).toHaveLength(1234)
    expect(JSON.parse(lines[0]!)).toMatchObject({ title: "Thing 1", internal: { type: "Thing" } })
  })
})

async function longId(target: string) {
  return json<NodesPage>(await run(["nodes", target, "--type", "Long", "--json"])).rows[0]?.id
}
