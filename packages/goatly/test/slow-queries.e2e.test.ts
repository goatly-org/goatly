import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { afterAll, expect, it } from "vitest"
import { bin, createSite, removeSite } from "./e2e-helpers"
import { isBun } from "../src/node/utils/runtime"

/**
 * Fewer page queries than the threshold of query workers run in the main thread, and those left
 * move to query workers when they are slow (see src/node/build/slow-queries.ts; slow-queries.test.ts
 * covers its rule). The query field `slow` takes SLOW_MS ms of CPU for the first SLOW pages; with
 * WAIT every page waits that long instead.
 */

const PAGES = 200
const SLOW = 30

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "slow-queries-site", private: true, type: "module" }),
  "gatsby-config.mjs": `export default { siteMetadata: { title: "Slow queries" } }\n`,
  "gatsby-node.mjs": `import path from "node:path"
export const createSchemaCustomization = ({ actions }) => {
  actions.createTypes("type Query { slow(n: Int): String }")
}
export const createResolvers = ({ createResolvers }) => {
  createResolvers({
    Query: {
      slow: {
        type: "String",
        async resolve(_source, { n }) {
          // (like a resolver that awaits something first: the queries that started run in turns)
          await null
          const ms = Number(process.env.SLOW_MS ?? 0)
          if (process.env.WAIT) await new Promise((resolve) => setTimeout(resolve, ms))
          else if (n <= ${SLOW}) for (const end = Date.now() + ms; Date.now() < end; );
          return "page " + n
        },
      },
    },
  })
}
export const createPages = ({ actions }) => {
  for (let n = 1; n <= ${PAGES}; n++)
    actions.createPage({ path: "/p" + n + "/", component: path.resolve("src/templates/page.jsx"), context: { n } })
}
`,
  "src/templates/page.jsx": `import { graphql } from "gatsby"
export default function Page({ data }) {
  return <h1>{data.slow}</h1>
}
export const query = graphql\`
  query Page($n: Int) { slow(n: $n) }
\`
`,
}

const dir = createSite("slow-queries", { files })
afterAll(() => removeSite(dir))

function build(env: Record<string, string>) {
  fs.rmSync(path.join(dir, ".cache"), { recursive: true, force: true })
  fs.rmSync(path.join(dir, "public"), { recursive: true, force: true })
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith("GOATLY_") && key !== "NODE_OPTIONS",
    ),
  )
  const r = spawnSync(process.execPath, [bin, "build", "--verbose"], {
    cwd: dir,
    encoding: "utf8",
    // (two workers on any machine)
    env: { ...clean, CI: "1", GOATLY_RENDER_WORKERS: "2", ...env },
  })
  // eslint-disable-next-line no-control-regex -- ANSI color codes
  const out = `${r.stdout}${r.stderr}`.replace(/\x1b\[[0-9;]*m/g, "")
  expect(r.status, out).toBe(0)
  const html = Array.from({ length: PAGES }, (_, i) =>
    fs.readFileSync(path.join(dir, "public", `p${i + 1}`, "index.html"), "utf8"),
  )
  return { out, html }
}

const MOVED = /run page queries - .* (\d+)\/\d+ .* (\d+) slow queries left/

// (Bun reports no event loop utilization)
it.skipIf(isBun)("moves page queries that work on a CPU to query workers", () => {
  const fast = build({})
  expect(fast.out).toMatch(new RegExp(`run page queries - .* ${PAGES}/${PAGES}`))
  expect(fast.out).not.toMatch(MOVED)

  const slow = build({ SLOW_MS: "200" })
  expect(slow.out).toMatch(MOVED)
  const [, here, left] = MOVED.exec(slow.out)!
  // (it moves with the second sample: 4 slow queries end every 0.8 s, 8 in a sample)
  expect(Number(here)).toBeLessThan(SLOW)
  expect(Number(here) + Number(left)).toBe(PAGES)
  expect(slow.out).toMatch(/workers?(, \d+ stopped for memory)?, \d+ queries/)
  expect(slow.html).toEqual(fast.html)
})

// (4 at a time they would take 10 s: 64 at a time 1 s)
it("keeps page queries that wait in the main thread, 64 at a time", () => {
  const waiting = build({ SLOW_MS: "200", WAIT: "1" })
  const step = new RegExp(`run page queries - ([\\d.]+)s - ${PAGES}/${PAGES}`)
  expect(waiting.out).toMatch(step)
  expect(waiting.out).not.toMatch(MOVED)
  expect(Number(step.exec(waiting.out)![1])).toBeLessThan(8)
})
