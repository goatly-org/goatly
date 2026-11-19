import { realpathSync } from "node:fs"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { createNodeId, uuidv5 } from "../src/node/utils/create-node-id"
import { createContentDigest } from "../src/node/utils/content-digest"
import { murmurhash } from "../src/node/utils/murmurhash"
import {
  applyTrailingSlashOption,
  generateComponentChunkName,
  generateHtmlPath,
  trailingSlashRedirect,
} from "../src/node/utils/paths"
import { camelCase } from "../src/node/schema/naming"
import { parseVmStatAvailableMb, planQueryWorkers } from "../src/node/utils/memory"

// real Gatsby packages installed for the example sites
// resolve the symlink so its own dependencies (gatsby-core-utils) are found next to
// it in the package store, instead of relying on a NODE_PATH set by the runner
const require = createRequire(
  realpathSync(
    fileURLToPath(
      new URL(
        "../../../examples/blog/node_modules/gatsby-source-filesystem/package.json",
        import.meta.url,
      ),
    ),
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

  it("redirects develop requests to the trailingSlash form, never to another host", () => {
    expect(trailingSlashRedirect("/about", "always")).toBe("/about/")
    expect(trailingSlashRedirect("/about/", "never")).toBe("/about")
    expect(trailingSlashRedirect("/about/", "always")).toBeNull()
    expect(trailingSlashRedirect("/about", "ignore")).toBeNull()
    // `Location: //evil.example:443/` (or `/\evil.example/`) would leave the dev server
    for (const p of ["//evil.example:443", "//evil.example.", "/\\evil.example", "//evil.example/"])
      for (const option of ["always", "never"] as const)
        expect([p, option, trailingSlashRedirect(p, option)]).toEqual([p, option, null])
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
    // a store not shared between threads: about 1.25 × the main thread's heap per worker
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

describe("parseVmStatAvailableMb", () => {
  // real `vm_stat` output of a busy 24 GB Mac: only ~61 MB "free" (what os.freemem() reports)
  const vmStat = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                     3927.
Pages active:                                 273584.
Pages inactive:                               269519.
Pages speculative:                              2390.
Pages wired down:                             243076.
Pages purgeable:                                  18.
File-backed pages:                            184437.
Anonymous pages:                              361056.
Pages stored in compressor:                  2558446.
Pages occupied by compressor:                 720351.
`
  it("counts reclaimable memory as available, like Activity Monitor", () => {
    // 24 GB − (app (anonymous − purgeable) + wired + compressed) = 24576 − 1324465 pages × 16 KB
    expect(parseVmStatAvailableMb(vmStat, 24576 * 1048576)).toBeCloseTo(24576 - 1324465 / 64)
  })

  it("returns undefined for output it doesn't understand", () => {
    expect(parseVmStatAvailableMb("", 24576 * 1048576)).toBeUndefined()
    expect(
      parseVmStatAvailableMb(vmStat.replace(/^Anonymous pages.*$/m, ""), 24576 * 1048576),
    ).toBeUndefined()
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
