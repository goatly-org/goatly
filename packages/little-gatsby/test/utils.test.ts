import { createRequire } from "node:module"
import { describe, expect, it } from "vitest"
import { createNodeId, uuidv5 } from "../src/node/utils/create-node-id"
import { createContentDigest } from "../src/node/utils/content-digest"
import { murmurhash } from "../src/node/utils/murmurhash"
import {
  applyTrailingSlashOption,
  generateComponentChunkName,
  generateHtmlPath,
} from "../src/node/utils/paths"
import { camelCase } from "../src/node/schema/naming"
import { planQueryWorkers } from "../src/node/utils/memory"

// real Gatsby packages installed for the example sites
const require = createRequire(
  new URL(
    "../../../examples/blog/node_modules/gatsby-source-filesystem/package.json",
    import.meta.url,
  ),
)
const coreUtils = require("gatsby-core-utils")

describe("Gatsby compatible utilities", () => {
  it("createContentDigest matches gatsby-core-utils", () => {
    for (const input of ["hello", { b: 2, a: [1, { z: 1, y: 2 }] }, Buffer.from("buffer")]) {
      expect(createContentDigest(input)).toBe(coreUtils.createContentDigest(input))
    }
  })

  it("murmurhash matches gatsby-core-utils (static query hashes)", () => {
    const text = "query { site { siteMetadata { title } } }"
    expect(murmurhash(text, 0)).toBe(coreUtils.murmurhash(text, 0))
  })

  it("uuidv5 matches RFC 4122 test vectors", () => {
    // uuid package test vector: v5("hello.example.com", DNS namespace)
    expect(uuidv5("hello.example.com", "6ba7b810-9dad-11d1-80b4-00c04fd430c8")).toBe(
      "fdda765f-fc57-5604-a269-52a7df8164ec",
    )
  })

  it("createNodeId is deterministic and namespaced", () => {
    expect(createNodeId("foo", "plugin-a")).toBe(createNodeId("foo", "plugin-a"))
    expect(createNodeId("foo", "plugin-a")).not.toBe(createNodeId("foo", "plugin-b"))
    expect(createNodeId(42)).toMatch(/^[0-9a-f-]{36}$/)
  })

  it("applies the trailingSlash option like Gatsby", () => {
    expect(applyTrailingSlashOption("/blog", "always")).toBe("/blog/")
    expect(applyTrailingSlashOption("/blog/", "never")).toBe("/blog")
    expect(applyTrailingSlashOption("/", "never")).toBe("/")
    expect(applyTrailingSlashOption("/404.html", "always")).toBe("/404.html")
    expect(applyTrailingSlashOption("/blog", "ignore")).toBe("/blog")
  })

  it("generates paths and chunk names", () => {
    expect(generateHtmlPath("/public", "/blog/post/")).toBe("/public/blog/post/index.html")
    expect(generateHtmlPath("/public", "/404.html")).toBe("/public/404.html")
    expect(generateComponentChunkName("/site/src/pages/index.tsx", "/site")).toBe(
      "component---src-pages-index-tsx",
    )
  })

  it("camelCase follows lodash for root query field names", () => {
    expect(camelCase("all MarkdownRemark")).toBe("allMarkdownRemark")
    expect(camelCase("SitePage")).toBe("sitePage")
    expect(camelCase("all HTMLPage")).toBe("allHtmlPage")
    expect(camelCase("child ImageSharp")).toBe("childImageSharp")
  })
})

describe("planQueryWorkers", () => {
  it("fits workers into the available memory (each copies the data layer, unless shared)", () => {
    // memory store: about 1.25 × the main thread's heap per worker
    const copy = planQueryWorkers({
      wanted: 3,
      heapUsedMb: 3000,
      sharedDatastore: false,
      availableMb: 10000,
    })
    expect(copy.count).toBe(2)
    expect(copy.heapLimitMb).toBeGreaterThanOrEqual(copy.perWorkerMb)
    // shared store: small workers with a lower heap limit
    const shared = planQueryWorkers({
      wanted: 3,
      heapUsedMb: 3000,
      sharedDatastore: true,
      availableMb: 9000,
    })
    expect(shared).toEqual({ count: 3, perWorkerMb: 512, heapLimitMb: 1536 })
  })

  it("takes the worker heap limit from LITTLE_GATSBY_WORKER_HEAP_MB", () => {
    process.env.LITTLE_GATSBY_WORKER_HEAP_MB = "900"
    try {
      expect(
        planQueryWorkers({ wanted: 2, heapUsedMb: 100, sharedDatastore: true, availableMb: 9000 })
          .heapLimitMb,
      ).toBe(900)
    } finally {
      delete process.env.LITTLE_GATSBY_WORKER_HEAP_MB
    }
  })
})

describe("configureBuildHeap", () => {
  it("lets worker heap limits apply although the process has a large --max-old-space-size", async () => {
    const { execFileSync } = await import("node:child_process")
    const memory = new URL("../dist/node/utils/memory.js", import.meta.url).href
    const script = `
      import { Worker } from "node:worker_threads"
      const { configureBuildHeap } = await import(${JSON.stringify(memory)})
      configureBuildHeap()
      const worker = new Worker(
        "import v8 from 'node:v8'; import { parentPort } from 'node:worker_threads'; parentPort.postMessage(v8.getHeapStatistics().heap_size_limit)",
        { eval: true, resourceLimits: { maxOldGenerationSizeMb: 384 } },
      )
      worker.once("message", (limit) => { console.log(Math.round(limit / 1048576)); worker.terminate() })
    `
    // (the built package – run `pnpm build` first)
    const out = execFileSync(
      process.execPath,
      ["--max-old-space-size=4000", "--input-type=module", "-e", script],
      { encoding: "utf8" },
    )
    expect(Number(out.trim())).toBeLessThan(1000)
  })
})
