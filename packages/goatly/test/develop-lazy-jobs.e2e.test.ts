import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { pipeStdio, removeSite, stopProcess, waitForOutput, freePort } from "./e2e-helpers"

/**
 * Lazy images in develop, as gatsby-plugin-sharp makes them: its resolvers create jobs that don't
 * run (`args.isLazy`), it registers their outputs when CREATE_JOB_V2 is dispatched, and its
 * onCreateDevServer middleware runs a job when the browser requests one of them. goatly dispatches
 * the action once the job's inputs are hashed (Gatsby: in createJobV2 itself), which takes a while
 * for big inputs (camera photos): an image requested right after the page data must still be
 * found. A local plugin does what gatsby-plugin-sharp does, with an input of 256 MB (sparse).
 */

const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")
const PORT = await freePort()
const IMAGE = "/static/lazy/image.txt"

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "develop-lazy-jobs-site", private: true, type: "module" }),
  "gatsby-config.mjs": `export default { plugins: ["lazy-plugin"] }\n`,
  "plugins/lazy-plugin/package.json": JSON.stringify({ name: "lazy-plugin", version: "1.0.0" }),
  "plugins/lazy-plugin/gatsby-node.mjs": `import fs from "node:fs"
import path from "node:path"
const lazy = new Map()
export const onPreBootstrap = ({ emitter }) => {
  emitter.on("CREATE_JOB_V2", (action) => {
    const job = action.payload.job
    if (action.plugin?.name !== "lazy-plugin" || !job.args.isLazy) return
    const file = path.join(job.outputDir, job.args.file)
    lazy.set("/" + path.relative(path.resolve("public"), file).replaceAll("\\\\", "/"), file)
  })
}
export const createSchemaCustomization = ({ actions }) =>
  actions.createTypes("type Query { lazyImage: String }")
export const createResolvers = ({ createResolvers, actions }) =>
  createResolvers({
    Query: {
      lazyImage: {
        resolve() {
          const job = {
            name: "WRITE",
            inputPaths: [path.resolve("big.bin")],
            outputDir: path.resolve("public/static/lazy"),
            args: { isLazy: true, file: "image.txt" },
          }
          actions.createJobV2(job).catch(() => {})
          return ${JSON.stringify(IMAGE)}
        },
      },
    },
  })
export const onCreateDevServer = ({ app }) => {
  app.use((req, res, next) => {
    const file = lazy.get(req.url.split("?")[0])
    if (!file) return next()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, "processed on request")
    lazy.delete(req.url.split("?")[0])
    res.sendFile(file)
  })
}
`,
  "plugins/lazy-plugin/gatsby-worker.mjs": `export async function WRITE({ args }) {
  if (args.isLazy) return {}
  throw new Error("only lazy jobs here")
}
`,
  "src/pages/index.jsx": `import { graphql } from "gatsby"
export default function Index({ data }) {
  return <main><a id="image" href={data.lazyImage}>image</a></main>
}
export const query = graphql\`
  query Index { lazyImage }
\`
`,
}

describe("e2e: develop serves a lazy image requested right after its page's data", () => {
  let dir = ""
  let child: ChildProcess | undefined
  let output = ""
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-develop-lazy-jobs-"))
    fs.symlinkSync(
      fs.realpathSync(path.join(import.meta.dirname, "fixtures/kitchen-sink/node_modules")),
      path.join(dir, "node_modules"),
      "dir",
    )
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
      fs.writeFileSync(path.join(dir, file), content)
    }
    // (hashed when the job is created: big enough to take a while, without taking disk space)
    fs.writeFileSync(path.join(dir, "big.bin"), "")
    fs.truncateSync(path.join(dir, "big.bin"), 256 * 1024 * 1024)
    child = spawn(process.execPath, [bin, "develop", "-p", String(PORT)], {
      cwd: dir,
      stdio: pipeStdio,
      env: { ...process.env, GOATLY_SILENT: "" },
    })
    child.stdout?.on("data", (data) => (output += data))
    child.stderr?.on("data", (data) => (output += data))
    await waitForOutput(child, `:${PORT}/___graphql`, "dev server")
  })
  afterAll(async () => {
    await stopProcess(child)
    if (dir) removeSite(dir)
  })

  it("waits for the job to be created", async () => {
    const pageData = await (
      await fetch(`http://localhost:${PORT}/page-data/index/page-data.json`)
    ).json()
    expect(pageData.result.data.lazyImage).toBe(IMAGE)
    const res = await fetch(`http://localhost:${PORT}${IMAGE}`)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("processed on request")
    // (not left to Vite, which warns about /static/ URLs of its public directory)
    expect(output).not.toContain("Files in the public directory")
  })
})
