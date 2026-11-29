import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { closeCaches, getCache, setCacheLayout, setCacheRoot } from "../src/node/cache"
import { removeSite } from "./e2e-helpers"

/**
 * Completed jobs (createJobV2) over several builds of a site whose page queries create a job each
 * (in a resolver, like gatsby-plugin-sharp's), run by query workers or by the main thread.
 */

const pkgDir = path.resolve(import.meta.dirname, "..")
const bin = path.join(pkgDir, "bin/little-gatsby.js")

const PLUGIN = `
const path = require("path")
exports.createSchemaCustomization = ({ actions }) => {
  actions.createTypes("type Query { processed(i: Int!): String, fired(i: Int!): String }")
}
exports.createResolvers = ({ createResolvers, actions }) => {
  createResolvers({ Query: {
  // (like gatsby-plugin-sharp's resolvers: the job is not awaited, the query worker waits for it)
  fired: { resolve: (_, { i }) => {
    actions.createJobV2({
      name: "SLOW",
      inputPaths: [path.join(process.cwd(), "inputs/" + i + ".txt")],
      outputDir: path.join(process.cwd(), "public/static/slow-" + i),
      args: { i },
    })
    return "fired"
  } },
  processed: { resolve: async (_, { i }) => {
    const outputDir = path.join(process.cwd(), "public/static/job-" + i)
    const result = await actions.createJobV2({
      name: "PROCESS",
      inputPaths: [path.join(process.cwd(), "inputs/" + i + ".txt")],
      outputDir,
      args: { i },
    })
    return result.text
  } } } })
}
exports.createPages = ({ actions }) => {
  const component = path.resolve("src/templates/page.js")
  for (let i = 0; i < 4; i++) actions.createPage({ path: "/p/" + i, component, context: { i } })
}
`

const WORKER = `
const fs = require("fs")
const path = require("path")
const { isMainThread } = require("worker_threads")
exports.PROCESS = async ({ inputPaths, outputDir, args }) => {
  fs.appendFileSync(path.join(process.cwd(), "calls.txt"), args.i + " " + isMainThread + "\\n")
  const text = fs.readFileSync(inputPaths[0].path, "utf8").toUpperCase()
  fs.mkdirSync(outputDir, { recursive: true })
  fs.writeFileSync(path.join(outputDir, "out.txt"), text)
  return { text }
}
exports.SLOW = async ({ inputPaths, outputDir, args }) => {
  await new Promise((resolve) => setTimeout(resolve, 800))
  fs.appendFileSync(path.join(process.cwd(), "slow-calls.txt"), args.i + "\\n")
  fs.mkdirSync(outputDir, { recursive: true })
  fs.copyFileSync(inputPaths[0].path, path.join(outputDir, "out.txt"))
  return {}
}
`

describe.each(["single", "partitioned"] as const)(
  "e2e: completed jobs between builds (%s)",
  (layout) => {
    let site: string
    beforeAll(() => {
      site = fs.mkdtempSync(path.join(os.tmpdir(), "lg-jobs-e2e-"))
      const write = (file: string, content: string) => {
        fs.mkdirSync(path.dirname(path.join(site, file)), { recursive: true })
        fs.writeFileSync(path.join(site, file), content)
      }
      write("package.json", JSON.stringify({ name: "jobs-site", private: true }))
      write(
        "gatsby-config.js",
        `module.exports = { cacheLayout: ${JSON.stringify(layout)}, plugins: ["processor"] }\n`,
      )
      write(
        "plugins/processor/package.json",
        JSON.stringify({ name: "processor", version: "1.0.0" }),
      )
      write("plugins/processor/gatsby-node.js", PLUGIN)
      write("plugins/processor/gatsby-worker.js", WORKER)
      write(
        "src/templates/page.js",
        `import { graphql } from "gatsby"
export default function Page({ data }) {
  return <p>{"processed: " + data.processed}</p>
}
export const query = graphql\`query ($i: Int!) { processed(i: $i) fired(i: $i) }\`
`,
      )
      for (let i = 0; i < 4; i++) write(`inputs/${i}.txt`, `input${i}`)
      const modules = path.join(site, "node_modules")
      fs.mkdirSync(modules)
      fs.symlinkSync(pkgDir, path.join(modules, "gatsby"), "dir")
      for (const name of ["react", "react-dom"])
        fs.symlinkSync(
          fs.realpathSync(path.join(pkgDir, "node_modules", name)),
          path.join(modules, name),
          "dir",
        )
    })
    afterAll(() => {
      if (site) removeSite(site)
    })

    const build = (env: Record<string, string> = {}) => {
      const { status, stdout, stderr } = spawnSync(process.execPath, [bin, "build"], {
        cwd: site,
        encoding: "utf8",
        env: { ...process.env, LITTLE_GATSBY_SILENT: "", CI: "1", ...env },
      })
      expect(status, stdout + stderr).toBe(0)
    }
    const queryWorkers = {
      LITTLE_GATSBY_PARALLEL_QUERY_THRESHOLD: "1",
      LITTLE_GATSBY_RENDER_WORKERS: "2",
    }
    /** the page queries run again (as after a template change) */
    const forgetQueries = () => {
      // (the single layout's files, the partitioned layout's directories)
      for (const file of [
        "data/query-state.json",
        "html-state.json",
        "data/query-state",
        "html-state",
      ])
        fs.rmSync(path.join(site, ".cache", file), { recursive: true, force: true })
    }
    /** the jobs that ran since the last call; `inMainThread`: whether all of them ran there */
    let inMainThread: boolean | undefined
    const calls = () => {
      const file = path.join(site, "calls.txt")
      const list = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : []
      fs.rmSync(file, { force: true })
      inMainThread = list.every((line) => line.endsWith(" true"))
      return list.map((line) => Number(line.split(" ")[0])).sort()
    }
    /** the SLOW jobs (not awaited by their resolver) that ran since the last call */
    const slowCalls = () => {
      const file = path.join(site, "slow-calls.txt")
      const list = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : []
      fs.rmSync(file, { force: true })
      return list.map(Number).sort()
    }
    const html = (i: number) =>
      fs
        .readFileSync(path.join(site, `public/p/${i}/index.html`), "utf8")
        .match(/processed: (\w+)/)?.[1]

    it("runs a job once, not again when the page queries run again", async () => {
      build(queryWorkers)
      expect(calls()).toEqual([0, 1, 2, 3])
      // (created by the query workers' resolvers, run in the main thread: forwarded)
      expect(inMainThread).toBe(true)
      expect(html(2)).toBe("INPUT2")
      // (the jobs a query did not await completed before its worker was done)
      expect(slowCalls()).toEqual([0, 1, 2, 3])
      expect(fs.readFileSync(path.join(site, "public/static/slow-2/out.txt"), "utf8")).toBe(
        "input2",
      )
      forgetQueries()
      build(queryWorkers)
      expect(calls()).toEqual([])
      expect(slowCalls()).toEqual([])
      expect(html(2)).toBe("INPUT2")
      // (the main thread's index has the records: pruned when stale)
      setCacheLayout(layout)
      setCacheRoot(path.join(site, ".cache"))
      const index = await getCache("little-gatsby-jobs").get<{ entries: { paths: string[] }[] }>(
        "index",
      )
      closeCaches()
      expect(index?.entries.map((entry) => path.basename(entry.paths.at(-1)!)).sort()).toEqual(
        [0, 0, 1, 1, 2, 2, 3, 3].map((i) => i + ".txt"),
      )
      // the main thread reuses what the workers recorded
      forgetQueries()
      build({ LITTLE_GATSBY_PARALLEL_QUERIES: "false" })
      expect(calls()).toEqual([])
      expect(slowCalls()).toEqual([])
    })

    it("runs a job again when its input changed or its output is gone", () => {
      const touched = new Date(Date.now() + 5000)
      fs.utimesSync(path.join(site, "inputs/0.txt"), touched, touched)
      fs.writeFileSync(path.join(site, "inputs/1.txt"), "changed")
      fs.rmSync(path.join(site, "public/static/job-3"), { recursive: true })
      forgetQueries()
      build(queryWorkers)
      expect(calls()).toEqual([1, 3])
      expect(slowCalls()).toEqual([1])
      expect(html(1)).toBe("CHANGED")
      expect(fs.readFileSync(path.join(site, "public/static/job-3/out.txt"), "utf8")).toBe("INPUT3")
    })

    it("runs the jobs again after the cache was invalidated", () => {
      fs.appendFileSync(path.join(site, "gatsby-config.js"), "// changed\n")
      build(queryWorkers)
      expect(calls()).toEqual([0, 1, 2, 3])
      expect(slowCalls()).toEqual([0, 1, 2, 3])
    })
  },
)
