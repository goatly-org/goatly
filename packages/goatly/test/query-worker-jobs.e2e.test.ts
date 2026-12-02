import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { removeSite } from "./e2e-helpers"

/**
 * Jobs (createJobV2) that resolvers create in query workers run in the main thread, like Gatsby's
 * worker-messaging: deduplicated across workers, and awaited before onPostBuild. A local plugin's
 * gatsby-worker logs each run; every page's query creates the same slow job (and awaits it), one
 * job of its own (not awaited) and one that fails.
 */

const pkgDir = path.resolve(import.meta.dirname, "..")
const bin = path.join(pkgDir, "bin/goatly.js")
const COUNT = 24

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "worker-jobs-site", private: true, type: "module" }),
  "gatsby-config.mjs": `export default { trailingSlash: "always", plugins: ["job-plugin"] }\n`,
  "gatsby-node.mjs": `import path from "node:path"
export const createPages = ({ actions }) => {
  for (let i = 1; i <= ${COUNT}; i++)
    actions.createPage({ path: "/p" + i + "/", component: path.resolve("src/templates/page.jsx"), context: { i } })
}
`,
  "plugins/job-plugin/package.json": JSON.stringify({ name: "job-plugin", version: "1.0.0" }),
  "plugins/job-plugin/gatsby-node.mjs": `import fs from "node:fs"
import path from "node:path"
import { threadId } from "node:worker_threads"
const out = path.resolve("jobs")
export const onPreInit = () => fs.mkdirSync(out, { recursive: true })
export const createSchemaCustomization = ({ actions }) =>
  actions.createTypes("type Query { sharedJob: String, ownJob(i: Int!): Boolean, failingJob: String }")
export const createResolvers = ({ createResolvers, actions }) =>
  createResolvers({
    Query: {
      sharedJob: {
        async resolve() {
          fs.appendFileSync(path.join(out, "requests.log"), threadId + "\\n")
          const job = { name: "SLOW", inputPaths: [], outputDir: path.join(out, "shared"), args: { v: 1, ms: 1000 } }
          return (await actions.createJobV2(job)).value
        },
      },
      ownJob: {
        resolve(_, { i }) {
          actions.createJobV2({ name: "SLOW", inputPaths: [], outputDir: path.join(out, "own-" + i), args: { v: i, ms: 300 } })
          return true
        },
      },
      failingJob: {
        async resolve() {
          try {
            await actions.createJobV2({ name: "FAIL", inputPaths: [], outputDir: path.join(out, "failing"), args: {} })
            return "resolved"
          } catch (e) {
            return e.message
          }
        },
      },
    },
  })
export const onPostBuild = () => {
  const done = fs.readdirSync(out).filter((d) => fs.existsSync(path.join(out, d, "done")))
  fs.writeFileSync(path.join(out, "post-build.json"), JSON.stringify(done))
}
`,
  "plugins/job-plugin/gatsby-worker.mjs": `import fs from "node:fs"
import path from "node:path"
export async function SLOW({ outputDir, args }) {
  fs.mkdirSync(outputDir, { recursive: true })
  fs.appendFileSync(path.resolve("jobs/runs.log"), path.basename(outputDir) + "\\n")
  await new Promise((r) => setTimeout(r, args.ms))
  fs.writeFileSync(path.join(outputDir, "done"), "")
  return { value: "job " + args.v }
}
export async function FAIL() {
  throw new Error("the job failed on purpose")
}
`,
  "src/templates/page.jsx": `import { graphql } from "gatsby"
export default function Page({ data }) {
  return <main><p id="shared">{data.sharedJob}</p><p id="failing">{data.failingJob}</p></main>
}
export const query = graphql\`
  query Page($i: Int!) { sharedJob ownJob(i: $i) failingJob }
\`
`,
}

/** `overrides`: files to replace (`null`: to leave out) */
function createSite(overrides: Record<string, string | null> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-worker-jobs-"))
  fs.symlinkSync(
    fs.realpathSync(path.join(import.meta.dirname, "fixtures/kitchen-sink/node_modules")),
    path.join(dir, "node_modules"),
    "dir",
  )
  for (const [file, content] of Object.entries({ ...files, ...overrides })) {
    if (content === null) continue
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  return dir
}

/**
 * kept in the builds' environment: `GOATLY_SHARED_QUEUE=1 pnpm vitest run <this file>` runs these
 * tests with the shared work queue (an experiment, docs/experiments-wasm-scheduling.md)
 */
const SHARED_QUEUE = "GOATLY_SHARED_QUEUE"

function build(dir: string): string {
  const env = { ...process.env }
  for (const key of Object.keys(env))
    if (key.startsWith("GOATLY_") && key !== SHARED_QUEUE) delete env[key]
  return execFileSync(process.execPath, [bin, "build"], {
    cwd: dir,
    encoding: "utf8",
    stdio: "pipe",
    env: { ...env, GOATLY_PARALLEL_QUERY_THRESHOLD: "1", GOATLY_WORKERS: "2" },
  })
}

describe("e2e: jobs of query workers run in the main thread", () => {
  let dir: string
  let output = ""
  const lines = (file: string) =>
    fs
      .readFileSync(path.join(dir, "jobs", file), "utf8")
      .split("\n")
      .filter(Boolean)
  beforeAll(() => {
    dir = createSite()
    output = build(dir)
  }, 120_000)
  afterAll(() => {
    if (dir) removeSite(dir)
  })

  it("runs a job that pages in several workers create once", () => {
    expect(output).toMatch(new RegExp(`2 workers, ${COUNT} queries`))
    expect(new Set(lines("requests.log")).size).toBeGreaterThanOrEqual(2)
    expect(lines("runs.log").filter((l) => l === "shared")).toEqual(["shared"])
    for (let i = 1; i <= COUNT; i++)
      expect(fs.readFileSync(path.join(dir, `public/p${i}/index.html`), "utf8")).toContain(
        '<p id="shared">job 1</p>',
      )
  })

  it("rejects the worker's promise of a job that failed", () => {
    expect(fs.readFileSync(path.join(dir, "public/p1/index.html"), "utf8")).toContain(
      '<p id="failing">the job failed on purpose</p>',
    )
  })

  it("finishes the jobs nobody awaited before onPostBuild", () => {
    const done: string[] = JSON.parse(
      fs.readFileSync(path.join(dir, "jobs/post-build.json"), "utf8"),
    )
    for (let i = 1; i <= COUNT; i++) expect(done).toContain(`own-${i}`)
    expect(lines("runs.log").filter((l) => l.startsWith("own-"))).toHaveLength(COUNT)
  })
})

describe("e2e: a job of a plugin without a gatsby-worker in a query worker", () => {
  let dir: string
  afterAll(() => {
    if (dir) removeSite(dir)
  })

  // (not awaited, like gatsby-plugin-sharp's jobs: the rejection fails the build, as without workers)
  it("fails the build", () => {
    dir = createSite({
      "plugins/job-plugin/gatsby-worker.mjs": null,
      "src/templates/page.jsx": `import { graphql } from "gatsby"
export default function Page() {
  return <main />
}
export const query = graphql\`
  query Page($i: Int!) { ownJob(i: $i) }
\`
`,
    })
    let failure: { status: number; stdout: string; stderr: string } | undefined
    try {
      build(dir)
    } catch (e) {
      failure = e as typeof failure
    }
    expect(failure?.status).toBe(1)
    expect(failure!.stdout + failure!.stderr).toContain(
      'Plugin "job-plugin" called createJobV2 but has no gatsby-worker file',
    )
  }, 120_000)
})
