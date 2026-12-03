import { execFileSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import fs, { realpathSync } from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import vm from "node:vm"
import { describe, expect, it, vi } from "vitest"
import { md5File, WHOLE_FILE_MAX } from "../src/compat/md5-file"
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
import {
  bunHeapBytes,
  collectGarbage,
  createEngineSizeGuard,
  createHeapGuard,
  engineLoadAheadBytes,
  heapCollectAt,
  heapRatio,
  heapReleaseAt,
  heapText,
  heapUsedMb,
  maxOldSpaceSizeArg,
  nodeDefaultHeapMb,
  outOfMemoryHint,
  parseVmStatAvailableMb,
  planQueryWorkers,
  planRenderWorkers,
  planWorkerHeap,
  releaseDropsEngine,
  releaseForHeap,
  type ReleaseRule,
  threadCpuMs,
  totalMemoryMb,
  userHeapLimit,
  watchGarbageCollections,
  workerLimitMb,
} from "../src/node/utils/memory"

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
    for (const input of ["hello", { b: 2, a: [1, { z: 1, y: 2 }] }, Buffer.from("buffer"), null]) {
      expect(createContentDigest(input)).toBe(coreUtils.createContentDigest(input))
    }
  })

  // the digest, or the class of the error it throws
  const digestOf = (digest: (input: unknown) => string, input: unknown) => {
    try {
      return digest(input)
    } catch (error) {
      return (error as Error).constructor
    }
  }
  const expectGatsbyDigest = (label: string, input: unknown) =>
    expect([label, digestOf(createContentDigest, input)]).toEqual([
      label,
      digestOf(coreUtils.createContentDigest, input),
    ])

  it("createContentDigest matches gatsby-core-utils for values of any type", () => {
    class Foo {
      b = 1
      a = 2
    }
    class WithHash {
      toHashableString() {
        return "hashable"
      }
    }
    class MyArray extends Array {}
    // holes are skipped by Array#map and written as "" by Array#toString
    const sparse: unknown[] = []
    sparse[1] = 1
    sparse[3] = 3
    sparse[7] = "x"
    sparse.length = 9
    const onlyHoles: unknown[] = []
    onlyHoles.length = 3
    const withProps = Object.assign([1, 2], { extra: 5 })
    const ctorObject = Object.assign([1, 2], { constructor: Object })
    const circular: Record<string, unknown> = { a: 1 }
    circular.self = circular
    const circularArray: unknown[] = [1]
    circularArray.push(circularArray)
    const inputs: Record<string, unknown> = {
      primitives: {
        s: "",
        n: 0,
        negativeZero: -0,
        nan: NaN,
        inf: -Infinity,
        big: 10n ** 30n,
        t: true,
        f: false,
        u: undefined,
        nl: null,
        sym: Symbol("s"),
        fn: function named(a: number) {
          return a
        },
        arrow: () => 1,
      },
      nested: { a: [[1, [2, [3, { z: [], y: {} }]]]], b: { c: { d: { e: "deep" } } } },
      dates: { d: new Date(0), d2: new Date("2020-02-02T10:00:00.123Z") },
      map: new Map<unknown, unknown>([
        ["b", 1],
        ["a", { y: 2, x: [1] }],
        [{ k: 1 }, "object key"],
        [1, 2],
      ]),
      set: new Set([3, 1, "b", "a", { o: 1 }]),
      typed: {
        u8: new Uint8Array([3, 1, 2]),
        f64: new Float64Array([1.5, -0]),
        big64: new BigInt64Array([1n, 2n]),
        buf: Buffer.from("hello"),
      },
      instances: {
        foo: new Foo(),
        hashable: new WithHash(),
        hashableInArray: [new WithHash(), 1],
        ownHashable: { toHashableString: () => "own", a: 1 },
        notHashable: { toHashableString: "not a function" },
        nullPrototype: Object.assign(Object.create(null), { b: 1, a: "x" }),
        // (a plain object whose prototype has an enumerable key: only own keys are hashed)
        inherited: Object.assign(Object.create({ inherited: 1 }), { own: 2 }),
        error: new Error("boom"),
        regexp: /a+b/gi,
        myArray: MyArray.from([1, 2]),
        boxed: [new Number(5), new String("str"), new Boolean(false)],
      },
      arrays: { sparse, onlyHoles, withProps, ctorObject, undefs: [undefined, null] },
      keys: { "": 1, "10": 2, "9": 3, b: 4, B: 5, _: 6, constructor: "not a function" },
      ownProtoKey: JSON.parse('{"__proto__": {"a": 1}, "b": 2}'),
      getter: {
        get z() {
          return "computed"
        },
        a: 1,
      },
      otherRealm: vm.runInNewContext("({ b: [1, 2], a: { c: 'x' } })"),
      // long strings are hashed on their own: non-Latin-1 text and lone surrogates next to them
      unicode: {
        ключ: "значение",
        "😀": "emoji 😀",
        "a\ud800": "lone \udc00 surrogate",
        long: "é".repeat(5000),
        longEmoji: "—".repeat(3000) + "😀".repeat(1000),
        mixed: ["a".repeat(10000), "—", "é".repeat(5000)],
        ["k".repeat(3000)]: "v".repeat(3000),
      },
      surrogates: {
        a: "\ud83d",
        b: "\ude00",
        c: ["\ud83d", "\ude00"],
        d: "z".repeat(3000) + "\ud83d",
        e: "\ude00" + "z".repeat(3000),
        f: ["q".repeat(3000) + "\ud83d", "\ude00" + "q".repeat(3000)],
        ["x".repeat(3000) + "\ud83d"]: "\ude00" + "y".repeat(3000),
      },
      lengths: {
        a: "x".repeat(2047),
        b: "x".repeat(2048),
        c: ["😀".repeat(1024), "", "y".repeat(2048)],
      },
      array: [1, "a", { b: [2] }],
      date: new Date(5),
      nullPrototype: Object.create(null),
      hashable: new WithHash(),
      ctorObjectOwn: { constructor: Object },
      // these throw in both
      ctorArrayOwn: { constructor: Array },
      invalidDate: { d: new Date(NaN) },
      circular,
      circularArray,
    }
    for (const [label, input] of Object.entries(inputs)) expectGatsbyDigest(label, input)
    expectGatsbyDigest("all", inputs)
  })

  it("createContentDigest matches gatsby-core-utils (seeded random values)", () => {
    let seed = 7
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647
    const string = () => {
      let s = ""
      const length = Math.floor(random() * (random() < 0.05 ? 5000 : 20))
      for (let i = 0; i < length; i++) {
        const r = random()
        const code =
          r < 0.8
            ? 32 + Math.floor(random() * 95)
            : r < 0.9
              ? 0x80 + Math.floor(random() * 0x2000)
              : 0xd800 + Math.floor(random() * 0x800)
        s += String.fromCharCode(code)
      }
      return s
    }
    const value = (depth: number): unknown => {
      const r = random()
      if (depth > 4 || r < 0.35) {
        const p = random()
        if (p < 0.4) return string()
        if (p < 0.6) return Math.floor(random() * 1e6) / (random() < 0.5 ? 1 : 7)
        if (p < 0.7) return random() < 0.5
        if (p < 0.8) return null
        if (p < 0.85) return undefined
        if (p < 0.9) return new Date(Math.floor(random() * 2e12))
        return -0
      }
      if (r < 0.65) {
        const list = Array.from({ length: Math.floor(random() * 6) }, () => value(depth + 1))
        if (random() < 0.1) list[list.length + 2] = 1
        return list
      }
      if (r < 0.7) return new Map([[string(), value(depth + 1)]])
      if (r < 0.72) return new Set([value(depth + 1), value(depth + 1)])
      const object: Record<string, unknown> = {}
      const keys = Math.floor(random() * 7)
      for (let i = 0; i < keys; i++) object[string()] = value(depth + 1)
      return object
    }
    const mismatches: unknown[] = []
    for (let i = 0; i < 500; i++) {
      const input = { root: value(0), i }
      const digest = digestOf(createContentDigest, input)
      if (digest !== digestOf(coreUtils.createContentDigest, input)) mismatches.push(input)
    }
    expect(mismatches).toEqual([])
  })

  it("md5File matches gatsby-core-utils", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-md5-file-"))
    try {
      const sizes = { empty: 0, max: WHOLE_FILE_MAX, "max+1": WHOLE_FILE_MAX + 1, large: 5 << 20 }
      for (const [name, size] of Object.entries(sizes))
        fs.writeFileSync(path.join(dir, name), randomBytes(size))
      fs.symlinkSync(path.join(dir, "max"), path.join(dir, "link"))
      for (const name of [...Object.keys(sizes), "link"]) {
        const file = path.join(dir, name)
        expect([name, await md5File(file)]).toEqual([name, await coreUtils.md5File(file)])
      }
      fs.mkdirSync(path.join(dir, "dir"))
      for (const [name, code] of [
        ["missing", "ENOENT"],
        ["dir", "EISDIR"],
      ]) {
        const file = path.join(dir, name)
        await expect(coreUtils.md5File(file)).rejects.toMatchObject({ code })
        await expect(md5File(file)).rejects.toMatchObject({ code })
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("md5File streams a FIFO", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-md5-file-"))
    try {
      const fifo = path.join(dir, "fifo")
      execFileSync("mkfifo", [fifo])
      const source = new URL("../src/compat/md5-file.ts", import.meta.url).href
      const script = `
        import fs from "node:fs"
        const { md5File } = await import(${JSON.stringify(source)})
        const fifo = ${JSON.stringify(fifo)}
        const [digest] = await Promise.all([md5File(fifo), fs.promises.writeFile(fifo, "fifo")])
        console.log(digest)
      `
      // (in a process of its own, as opening the FIFO synchronously would wait for the writer
      // forever; node strips the source's types)
      const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
        encoding: "utf8",
        timeout: 30_000,
      })
      fs.writeFileSync(path.join(dir, "file"), "fifo")
      expect(out.trim()).toBe(await coreUtils.md5File(path.join(dir, "file")))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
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
    // (like the uuid package: a namespace that is not 16 bytes must not hash stale buffer bytes)
    for (const ns of ["", "zz", "6ba7b810-9dad-11d1-80b4-00c04fd430", "{6ba7b810-9dad-11d1}"]) {
      expect(() => uuidv5("x", ns)).toThrow("Invalid UUID")
    }
  })

  it("createNodeId is deterministic and namespaced", () => {
    expect(createNodeId("foo", "plugin-a")).toBe(createNodeId("foo", "plugin-a"))
    expect(createNodeId("foo", "plugin-a")).not.toBe(createNodeId("foo", "plugin-b"))
    expect(createNodeId(42)).toMatch(/^[0-9a-f-]{36}$/)
  })

  it("createNodeId matches Gatsby's ids", () => {
    // computed with the uuid package: v5(id, v5(namespace, seed)), like Gatsby
    const ids: [string | number, string, string][] = [
      ["Post-1", "default-site-plugin", "bfa194d1-0cbd-5423-8369-23b5ef34dec4"],
      [42, "default-site-plugin", "d437d290-f253-5324-9fa8-8c58eb8af0ff"],
      [
        "/site/content/blog/hello-world/index.md",
        "gatsby-source-filesystem",
        "daf44fb1-69bc-5d2d-8a6e-568a0d84a5ea",
      ],
      ["ünï-✓-😀 日本語", "gatsby-transformer-remark", "b713a74c-5658-524c-bfb4-f22fd501f84e"],
      ["x", "ünï-✓-😀", "b11be7b0-bb62-5ebd-8996-a314a6f8dde4"],
      // larger than the reused hash input
      ["é".repeat(3000), "p", "221e7a65-fa92-5a68-be2e-de266e509308"],
      ["😀".repeat(1000), "p", "026eb428-295a-5a0e-a57c-c3e25b0e887b"],
    ]
    for (const [id, namespace, expected] of ids) expect(createNodeId(id, namespace)).toBe(expected)
  })

  it("createNodeId matches a Hash object uuid v5, also for lone surrogates", () => {
    // (the uuid package throws for lone surrogates, Node's UTF-8 encoding makes them U+FFFD)
    const v5 = (name: string, namespace: string) => {
      const hash = createHash("sha1")
      hash.update(Buffer.from(namespace.replace(/-/g, ""), "hex"))
      hash.update(name, "utf8")
      const bytes = hash.digest()
      bytes[6] = (bytes[6]! & 0x0f) | 0x50
      bytes[8] = (bytes[8]! & 0x3f) | 0x80
      const hex = bytes.toString("hex")
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
    }
    let seed = 1
    const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff)
    // (1, 2 and 3 UTF-8 bytes per code unit, surrogates paired or not)
    const randomName = () =>
      String.fromCharCode(
        ...Array.from({ length: next() % 200 }, () => next() % [0x80, 0x800, 0x10000][next() % 3]!),
      )
    // the last two: exactly the 4096 bytes of the reused hash input, and one char more
    const names = ["", "a\ud800b", "\udc00", "x\ud83d", "€".repeat(1360), "€".repeat(1361)]
    for (let i = 0; i < 500; i++) names.push(randomName())
    const ns = v5("plugin", "638f7a53-c567-4eca-8fc1-b23efb1cfb2b")
    // all ids compared at the end: the ones returned earlier must not change
    const ids = names.map((name) => createNodeId(name, "plugin"))
    expect(ids).toEqual(names.map((name) => v5(name, ns)))
    for (const n of [0, -2.5, 1e21, NaN]) expect(createNodeId(n, "plugin")).toBe(v5(String(n), ns))
    expect(uuidv5("x".repeat(5000), ns)).toBe(v5("x".repeat(5000), ns))
  })

  it("createNodeId matches Gatsby", () => {
    // gatsby@5.16.1 dist/utils/create-node-id
    expect(createNodeId("foo", "plugin-a")).toBe("2cdb1932-7913-5522-88f1-06a6fe34efce")
    expect(createNodeId("x", "")).toBe("79a3dd9a-4500-5377-80a0-e9690d3d0f09")
    expect(createNodeId(42, "")).toBe("76360206-5d63-5f1c-b3ef-38221c52a174")
    expect(createNodeId("", "")).toBe("2c3e624a-5b35-5c6a-818b-f6db49925fd8")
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
    // path.join off POSIX, like Gatsby
    expect(generateHtmlPath("/public", "/blog/post/")).toBe(
      path.join("/public/blog/post/index.html"),
    )
    expect(generateHtmlPath("/public", "/404.html")).toBe(path.join("/public/404.html"))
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

// (no NODE_OPTIONS of the test run leaks in: env and execArgv are given)
const machine = { env: {}, execArgv: [], nodeDefaultMb: 2096, mainMb: 10303 }

describe("planQueryWorkers", () => {
  it("fits workers into the available memory (each copies the data layer, unless shared)", () => {
    // a store not shared between threads: about 1.25 × the main thread's heap per worker
    const copy = planQueryWorkers({
      ...machine,
      wanted: 3,
      heapUsedMb: 3000,
      sharedDatastore: false,
      availableMb: 10000,
      limitMb: 16384,
    })
    expect(copy.count).toBe(2)
    expect(copy.needMb).toBe(4006)
    expect(copy.perWorkerMb).toBe(4006 + 128)
    expect(copy.heap.limitMb).toBeGreaterThanOrEqual(Math.ceil(4006 * 1.5))
    // shared store: small workers – which still get at least Node's default heap limit
    const shared = planQueryWorkers({
      ...machine,
      wanted: 3,
      heapUsedMb: 3000,
      sharedDatastore: true,
      availableMb: 9000,
      limitMb: 16384,
    })
    expect(shared.count).toBe(3)
    // (nothing known of the nodes: 512 MB for heap and engine, and what a worker takes beside)
    expect(shared).toMatchObject({ needMb: 512, engineMb: 0, perWorkerMb: 640 })
    expect(shared.heap.limitMb).toBeGreaterThanOrEqual(2096)
  })

  it("estimates a worker's engine by what the main thread's engine held, 1.5 KB for other nodes", () => {
    const plan = (availableMb: number, limitMb: number, more: object = {}) =>
      planQueryWorkers({
        ...machine,
        wanted: 3,
        heapUsedMb: 300,
        sharedDatastore: true,
        availableMb,
        limitMb,
        nodes: 8700,
        engine: { memoryMb: 48, nodes: 8200 },
        ...more,
      })
    // a small site: 1.5 × (48 MB + 500 nodes × 1.5 KB) for the engine, 96 MB + the index for the
    // heap, 128 MB beside
    expect(plan(12000, 16384)).toMatchObject({
      count: 3,
      engineMb: 74,
      needMb: 173,
      perWorkerMb: 301,
    })
    // 400,000 nodes more, which createPages didn't query
    const large = { nodes: 408700 }
    expect(plan(12000, 16384, large)).toMatchObject({
      count: 3,
      engineMb: 953,
      needMb: 953 + 96 + 100,
      perWorkerMb: 953 + 96 + 100 + 128,
    })
    // (1024 MB are left free, as a fixed pool always did)
    expect(plan(3500, 16384, large).count).toBe(1)
    expect(plan(3600, 16384, large).count).toBe(2)
  })

  it("shares among the heaps what the engines leave: no budget gives an engine's memory back", () => {
    const plan = (availableMb: number, nodes: number) =>
      planQueryWorkers({
        ...machine,
        wanted: 3,
        heapUsedMb: 300,
        sharedDatastore: true,
        availableMb,
        limitMb: 16384,
        nodes,
        engine: { memoryMb: 48, nodes: 8200 },
      })
    // 3 workers with engines of 953 MB in 5000 MB: (5000 − 3 × 953 − 1024) / 4 for a heap –
    // not (5000 − 1024) / 4 = 994 MB, which with the engines is more than there is
    const large = plan(5000, 408700)
    expect(large).toMatchObject({ count: 3, engineMb: 953 })
    expect(large.heap.budgetMb).toBe(Math.floor((5000 - 3 * 953 - 1024) / 4))
    expect(3 * (large.heap.budgetMb! + 953 + 128)).toBeLessThan(5000)
    // small engines take little of it
    const small = plan(5000, 8700)
    expect(small).toMatchObject({ count: 3, engineMb: 74 })
    expect(small.heap.budgetMb).toBe(Math.floor((5000 - 3 * 74 - 1024) / 4))
  })

  it("leaves a share of a small machine's memory free, not 1 GB – and starts one worker at least", () => {
    const plan = (availableMb: number, limitMb: number, sharedDatastore = true) =>
      planQueryWorkers({
        ...machine,
        wanted: 3,
        heapUsedMb: 300,
        sharedDatastore,
        availableMb,
        limitMb,
        nodes: 8700,
        engine: { memoryMb: 48, nodes: 8200 },
      })
    // 2 GB: 2 × 250 MB of reserve and 250 MB for the main thread are left, 301 MB a worker
    expect(plan(1700, 2000).count).toBe(3)
    expect(plan(1300, 2000).count).toBe(1)
    // 1 GB: 2 × 125 + 128 MB
    expect(plan(990, 1000).count).toBe(2)
    expect(plan(728, 1000).count).toBe(1)
    // a worker renders as it goes: with a shared store one starts even when none fits – a store
    // that is copied is built again in every worker
    expect(plan(200, 1000).count).toBe(1)
    expect(plan(200, 1000, false).count).toBe(0)
  })

  it("adds the engine to a copied store's workers, and counts no node twice", () => {
    // a store that is copied: the copy (1.25 × the main thread's heap) and the engine – what the
    // main thread's held (100 MB) and 1.5 KB for each of the 450,000 nodes it had not loaded,
    // × 1.5
    const copy = planQueryWorkers({
      ...machine,
      wanted: 3,
      heapUsedMb: 3000,
      sharedDatastore: false,
      availableMb: 13107,
      limitMb: 16384,
      nodes: 500000,
      engine: { memoryMb: 100, nodes: 50000 },
    })
    expect(copy).toMatchObject({ count: 2, engineMb: 1139, needMb: 5145, perWorkerMb: 5273 })
    // an engine that held more nodes than the store counts now (deleted since): nothing is taken
    // off what it held – 1.5 × 48 MB, not 1.5 × (48 MB − 91,300 nodes × 1.5 KB), which is less
    // than no engine at all (−128 MB)
    const held = planQueryWorkers({
      ...machine,
      wanted: 3,
      heapUsedMb: 300,
      sharedDatastore: true,
      availableMb: 13107,
      limitMb: 16384,
      nodes: 8700,
      engine: { memoryMb: 48, nodes: 100000 },
    })
    expect(held.engineMb).toBe(72)
  })

  it("takes the worker heap limit from GOATLY_WORKER_HEAP_MB", () => {
    const plan = planQueryWorkers({
      ...machine,
      env: { GOATLY_WORKER_HEAP_MB: "900" },
      wanted: 2,
      heapUsedMb: 100,
      sharedDatastore: true,
      availableMb: 9000,
    })
    expect(plan.heap).toEqual({
      limitMb: 900,
      ladder: [900, 900, 900],
      source: "GOATLY_WORKER_HEAP_MB",
    })
  })
})

describe("worker heap limits", () => {
  it("gives workers an equal share of the free memory, at least Node's default", () => {
    const heap = (workers: number, availableMb: number, more: object = {}) =>
      planWorkerHeap({ ...machine, workers, availableMb, ...more })
    // (12500 − 1024) / (3 workers + the main thread)
    expect(heap(3, 12500)).toEqual({
      limitMb: 2869,
      ladder: [2869, 5738, 10303],
      source: "default",
    })
    expect(heap(2, 12500).limitMb).toBe(3825)
    expect(heap(3, 4000).limitMb).toBe(2096)
    expect(heap(15, 50000, { nodeDefaultMb: 4144 }).limitMb).toBe(4144)
    // a limit above the share (Node's default): the share is the budget the workers' heap guard
    // and buffer measure against – 6 cores and 10 GB free of 30 GB: 5 × 4144 MB would be 20 GB
    expect(heap(5, 10240, { nodeDefaultMb: 4144 })).toEqual({
      limitMb: 4144,
      ladder: [4144, 8288, 10303],
      source: "default",
      budgetMb: 1536,
    })
    // workers that copy the data layer
    expect(heap(3, 4000, { minMb: 6009 }).limitMb).toBe(6009)
    // without limited heap growth a higher limit costs memory: Node's default
    expect(heap(3, 12500, { env: { GOATLY_HEAP_GROWING_PERCENT: "0" } }).limitMb).toBe(2096)
    expect(heap(3, 12500, { env: { GOATLY_HEAP_LIMIT: "off" } }).limitMb).toBe(2096)
  })

  it("applies a limit the user chose for Node to the workers, but not the bin's own", () => {
    const heap = (env: NodeJS.ProcessEnv, execArgv: string[] = []) =>
      planWorkerHeap({ ...machine, env, execArgv, workers: 3, availableMb: 12500 })
    // (a limit for every thread, not a share of the free memory: the share is the budget)
    expect(heap({ NODE_OPTIONS: "--max-old-space-size=3000" })).toEqual({
      limitMb: 3000,
      ladder: [3000, 3000, 3000],
      source: "--max-old-space-size",
      budgetMb: 2869,
    })
    expect(
      planWorkerHeap({
        ...machine,
        env: { NODE_OPTIONS: "--max-old-space-size=6144" },
        execArgv: [],
        workers: 5,
        availableMb: 10240,
      }),
    ).toMatchObject({ limitMb: 6144, budgetMb: 1536 })
    // the node arguments win over NODE_OPTIONS
    expect(
      heap({ NODE_OPTIONS: "--max-old-space-size=3000" }, ["--max_old_space_size=5000"]),
    ).toMatchObject({ limitMb: 5000 })
    // the bin restarted Node with 75% of the memory: not the user's choice
    expect(heap({ GOATLY_RESPAWNED: "1" }, ["--max-old-space-size=10255"])).toMatchObject({
      limitMb: 2869,
      source: "default",
    })
    expect(heap({ GOATLY_RESPAWNED: "1", GOATLY_HEAP_LIMIT: "3000" })).toMatchObject({
      limitMb: 3000,
      source: "GOATLY_HEAP_LIMIT",
    })
    // GOATLY_WORKER_HEAP_MB wins – also below Node's default
    const workers = heap({
      NODE_OPTIONS: "--max-old-space-size=3000",
      GOATLY_WORKER_HEAP_MB: "700",
    })
    expect(workers).toMatchObject({ limitMb: 700, source: "GOATLY_WORKER_HEAP_MB" })
    // (the workers' own limit: no budget besides it)
    expect(workers.budgetMb).toBeUndefined()
  })

  it("parses --max-old-space-size and Node's default heap limit", () => {
    // spellings V8 accepts: mixed separators, a quoted value in NODE_OPTIONS
    expect(maxOldSpaceSizeArg(["--max-old_space_size=3000"])).toBe(3000)
    expect(userHeapLimit({ NODE_OPTIONS: '--max-old-space-size="3000"' }, [])?.mb).toBe(3000)
    // (Node ignores a single-quoted NODE_OPTIONS token)
    expect(userHeapLimit({ NODE_OPTIONS: "'--max-old-space-size=3000'" }, [])).toBeUndefined()
    // a share of the memory (or of the container's limit), as Node computes it
    const share = userHeapLimit({ NODE_OPTIONS: "--max-old-space-size-percentage=5" }, [])
    expect(share?.source).toBe("--max-old-space-size-percentage")
    expect(share!.mb).toBeGreaterThan(0)
    expect(share!.mb).toBeLessThanOrEqual(Math.ceil(totalMemoryMb() * 0.05))
    expect(maxOldSpaceSizeArg(["--max-old-space-size=1000", "--max_old_space_size=2000"])).toBe(
      2000,
    )
    expect(maxOldSpaceSizeArg(["--max-old-space-size=0"])).toBe(0)
    expect(maxOldSpaceSizeArg(["--max-semi-space-size=64"])).toBe(0)
    expect(userHeapLimit({ GOATLY_HEAP_LIMIT: "off" }, [])).toBeUndefined()
    expect(nodeDefaultHeapMb({ GOATLY_NODE_HEAP_MB: "4144" }, [])).toBe(4144)
    // the bin restarted Node and didn't say: V8's formula for this machine
    const formula = nodeDefaultHeapMb({ GOATLY_RESPAWNED: "1" }, [])
    expect(formula).toBeGreaterThanOrEqual(524)
    expect(formula).toBeLessThanOrEqual(4144)
  })

  it("raises the limit of replacement workers, within the free memory", () => {
    const auto = planWorkerHeap({ ...machine, workers: 3, availableMb: 12500 })
    expect(workerLimitMb(auto, 0)).toBe(2869)
    const replacement = workerLimitMb(auto, 1)!
    expect(replacement).toBeGreaterThanOrEqual(2869)
    expect(replacement).toBeLessThanOrEqual(5738)
    const start = planWorkerHeap({
      ...machine,
      env: { GOATLY_WORKER_HEAP_START_MB: "256" },
      workers: 2,
      availableMb: 12500,
    })
    expect(start.ladder).toEqual([256, 512, 10303])
    // a limit the user chose stays
    const fixed = planWorkerHeap({
      ...machine,
      env: { GOATLY_WORKER_HEAP_MB: "700" },
      workers: 2,
    })
    expect([0, 1, 2].map((rung) => workerLimitMb(fixed, rung))).toEqual([700, 700, 700])
  })

  it("plans render workers: one per batch at most, as many as fit into memory", () => {
    const plan = (wanted: number, batches: number, availableMb: number) =>
      planRenderWorkers({ ...machine, wanted, batches, availableMb }).count
    expect(plan(16, 5, 12500)).toBe(5)
    expect(plan(3, 600, 12500)).toBe(3)
    expect(plan(3, 600, 1400)).toBe(1)
    expect(plan(1, 600, 12500)).toBe(1)
  })

  it("explains how to change the limit that was too small", () => {
    const hint = (env: NodeJS.ProcessEnv) =>
      outOfMemoryHint(planWorkerHeap({ ...machine, env, workers: 2, availableMb: 9000 }))
    expect(hint({})).toMatch(/GOATLY_WORKER_HEAP_MB=<MB> sets/)
    expect(hint({ GOATLY_WORKER_HEAP_MB: "700" })).toMatch(/GOATLY_WORKER_HEAP_MB: raise it/)
    expect(hint({ NODE_OPTIONS: "--max-old-space-size=3000" })).toMatch(
      /the limit you set with --max-old-space-size/,
    )
    // the main thread is only suggested when its limit is higher than what the workers had
    const heap = planWorkerHeap({ ...machine, workers: 2, availableMb: 9000 })
    expect(outOfMemoryHint(heap, 100)).toMatch(/`renderWorkers: 1` in gatsby-config/)
    expect(outOfMemoryHint(heap, 1_000_000)).not.toMatch(/renderWorkers/)
    // a limit the user set for Node is the main thread's, too
    const user = planWorkerHeap({
      ...machine,
      env: { NODE_OPTIONS: "--max-old-space-size=600" },
      workers: 2,
    })
    expect(outOfMemoryHint(user, 100)).not.toMatch(/renderWorkers/)
  })
})

describe("worker heap budgets on Bun", () => {
  const bun = { ...machine, runtime: "bun" as const }
  const MB = 1024 * 1024

  it("plans the same numbers as budgets, with one rung (no thread runs out of memory alone)", () => {
    const heap = planWorkerHeap({ ...bun, workers: 3, availableMb: 12500 })
    expect(heap).toEqual({
      limitMb: 2869,
      ladder: [2869, 2869, 2869],
      source: "default",
      soft: true,
    })
    expect([0, 1, 2].map((rung) => workerLimitMb(heap, rung))).toEqual([2869, 2869, 2869])
    expect(heapText(heap)).toBe("heap budget 2869 MB (default)")
    // no floor of Node's default (2096 here): the budgets fit into the free memory together
    const many = planWorkerHeap({ ...bun, workers: 7, availableMb: 8192 })
    expect(many.limitMb).toBe(896)
    expect(7 * many.limitMb! + 1024).toBeLessThanOrEqual(8192)
    expect(planWorkerHeap({ ...bun, workers: 3, availableMb: 1500 }).limitMb).toBe(256)
    // workers that copy the data layer need their estimate
    expect(planWorkerHeap({ ...bun, workers: 3, availableMb: 4000, minMb: 6009 }).limitMb).toBe(
      6009,
    )
    // (V8's growth settings don't apply)
    for (const env of [{ GOATLY_HEAP_LIMIT: "off" }, { GOATLY_HEAP_GROWING_PERCENT: "0" }])
      expect(planWorkerHeap({ ...bun, env, workers: 3, availableMb: 12500 }).limitMb).toBe(2869)
    // (Node keeps its limits and replacement ladder)
    expect(planWorkerHeap({ ...machine, workers: 3, availableMb: 12500 }).soft).toBeUndefined()
  })

  it("takes budgets the user chose from goatly's variables only: Bun ignores V8's flags", () => {
    const heap = (env: NodeJS.ProcessEnv, execArgv: string[] = []) =>
      planWorkerHeap({ ...bun, env, execArgv, workers: 3, availableMb: 12500 })
    expect(heap({ NODE_OPTIONS: "--max-old-space-size=3000" })).toMatchObject({
      limitMb: 2869,
      source: "default",
    })
    expect(heap({}, ["--max-old-space-size=3000"])).toMatchObject({ limitMb: 2869 })
    expect(heap({ GOATLY_HEAP_LIMIT: "3000" })).toEqual({
      limitMb: 3000,
      ladder: [3000, 3000, 3000],
      source: "GOATLY_HEAP_LIMIT",
      soft: true,
    })
    expect(heap({ GOATLY_WORKER_HEAP_MB: "700" })).toMatchObject({
      limitMb: 700,
      source: "GOATLY_WORKER_HEAP_MB",
      soft: true,
    })
    expect(userHeapLimit({ NODE_OPTIONS: "--max-old-space-size=3000" }, [], "bun")).toBeUndefined()
  })

  it("measures a worker's heap against its budget", () => {
    const usage = (heapUsed: number, heapTotal: number) => () => ({
      heapUsed: heapUsed * MB,
      heapTotal: heapTotal * MB,
    })
    // the larger of the live objects (as of the last GC) and the heap's blocks (garbage included)
    expect(heapRatio(1000, "bun", usage(300, 500))).toBe(0.5)
    expect(heapRatio(1000, "bun", usage(700, 500))).toBe(0.7)
    // without a budget: nothing to measure against
    expect(heapRatio(undefined, "bun", usage(700, 500))).toBe(0)
    // the engine's memory is no part of the heap, but Bun counts it there, twice: a worker with
    // an engine of 600 MB reads 1,400 MB of heap for 200 MB of its own
    const engine = 600 * MB
    expect(heapRatio(1000, "bun", usage(1400, 150), engine)).toBe(0.2)
    expect(bunHeapBytes(usage(1400, 150)(), engine)).toBe(200 * MB)
    // (a memory that grew since the last collection is not all counted yet: the heap's blocks
    // are the least it holds)
    expect(heapRatio(1000, "bun", usage(700, 150), engine)).toBe(0.15)
    // (Node: V8's heap and limit of this thread – or a budget below the limit)
    const node = heapRatio(undefined, "node", usage(1e6, 1e6))
    expect(node).toBeGreaterThan(0)
    expect(node).toBeLessThan(1)
    // (a budget above the limit: the limit)
    expect(heapRatio(1e9, "node", usage(1e6, 1e6))).toBeLessThan(1)
    // (1 MB: any thread uses more)
    expect(heapRatio(1, "node", usage(1e6, 1e6))).toBeGreaterThan(1)
  })

  it("tells a worker's heap without its engine's memory, never less than the heap's own blocks", () => {
    // (heapUsedMb reads the process itself: the worker above, with an engine of 600 MB)
    const usage = vi.spyOn(process, "memoryUsage").mockReturnValue({
      rss: 2000 * MB,
      heapTotal: 150 * MB,
      heapUsed: 1400 * MB,
      external: 0,
      arrayBuffers: 0,
    })
    try {
      // what the worker tells the pool as its heap: 1,400 MB less the engine's 600 MB twice –
      // told with them, the pool ran 1 worker where 3 fit
      expect(heapUsedMb("bun", 600 * MB)).toBe(200)
      // (no engine: all of it is the heap's)
      expect(heapUsedMb("bun")).toBe(1400)
      // an engine that Bun has not counted twice yet (700 MB twice would leave no heap at all):
      // the heap's blocks are the least it holds
      expect(heapUsedMb("bun", 700 * MB)).toBe(150)
      // (Node: V8's used heap, which counts none of the engine – nothing is taken off)
      expect(heapUsedMb("node", 600 * MB)).toBeGreaterThan(0)
    } finally {
      usage.mockRestore()
    }
  })

  it("drops a Bun worker's caches when its heap stays above 70% of the budget", () => {
    let heapUsed = 750 * MB
    let heapTotal = 760 * MB
    const calls: string[] = []
    const guard = createHeapGuard({
      env: {},
      ratio: () => heapRatio(1000, "bun", () => ({ heapUsed, heapTotal })),
      release: () => calls.push("release"),
      gc: (full) => {
        calls.push(full ? "full gc" : "gc")
        // (Bun.gc(true) sweeps: the blocks shrink to the live objects)
        heapTotal = heapUsed
        if (full) heapUsed = heapTotal = 300 * MB
      },
    })
    guard.afterBatch()
    expect(calls).toEqual(["gc", "release", "full gc"])
    expect(guard.releases).toBe(1)
  })

  it("explains what to do on Bun, where no thread has a heap limit", () => {
    const heap = planWorkerHeap({ ...bun, workers: 2, availableMb: 9000 })
    expect(outOfMemoryHint(heap)).toMatch(/Bun has no heap limit per thread/)
    expect(outOfMemoryHint(heap)).toMatch(/GOATLY_RENDER_WORKERS/)
  })
})

describe("query workers' heap guard", () => {
  /**
   * a heap as shares of its budget: what is in use, and what a plain GC and a release (with its
   * full GC) leave
   */
  const heap = (state: { used: number; live: number; released: number }) => {
    const calls: string[] = []
    const options = {
      env: {},
      ratio: () => state.used,
      release: () => calls.push("release"),
      gc: (full: boolean) => {
        calls.push(full ? "full gc" : "gc")
        state.used = full ? state.released : state.live
      },
    }
    return { state, calls, options }
  }
  /** `n` batches with this heap in use, of which `live` is no garbage */
  const run = (
    guard: { afterBatch(): void },
    state: { used: number; live: number },
    n: number,
    used: number,
    live = used,
  ) => {
    for (let i = 0; i < n; i++) {
      state.used = used
      state.live = live
      guard.afterBatch()
    }
  }

  describe("at the heap limit", () => {
    it("collects garbage first and drops caches only when the heap stays full", () => {
      /** heap in use; what a plain GC and what a release (+ a full GC) leave */
      let used = 0.75
      let afterGc = 0.4
      const afterRelease = 0.3
      const calls: string[] = []
      const guard = createHeapGuard({
        env: {},
        ratio: () => used,
        release: () => calls.push("release"),
        gc: (full) => {
          calls.push(full ? "full gc" : "gc")
          used = full ? afterRelease : afterGc
        },
      })
      // garbage: a GC frees enough – the caches stay
      guard.afterBatch()
      expect(calls).toEqual(["gc"])
      expect(guard.releases).toBe(0)
      expect(guard.live).toBe(0.4)
      // live data fills the heap: the caches are dropped
      used = 0.75
      afterGc = 0.74
      for (let i = 0; i < 16; i++) guard.afterBatch()
      expect(calls).toEqual(["gc", "gc", "release", "full gc"])
      expect(guard.releases).toBe(1)
      expect(guard.checks).toBe(3)
      expect(guard.live).toBe(0.3)
      // checked again after 8 batches (the release freed enough)
      used = 0.75
      for (let i = 0; i < 7; i++) guard.afterBatch()
      expect(guard.releases).toBe(1)
      guard.afterBatch()
      expect(guard.releases).toBe(2)
      // always at 85%
      used = 0.86
      afterGc = 0.86
      guard.afterBatch()
      expect(guard.releases).toBe(3)
    })

    it("checks less often while releases or GCs free little", () => {
      let used = 0.75
      const guard = createHeapGuard({
        env: {},
        ratio: () => used,
        release: () => {},
        // (nothing is freed: neither garbage nor caches)
        gc: () => {},
      })
      guard.afterBatch()
      expect(guard.releases).toBe(1)
      // the release freed < 10%: the next check after 16 batches – also at 85%
      used = 0.86
      for (let i = 0; i < 15; i++) guard.afterBatch()
      expect(guard.releases).toBe(1)
      guard.afterBatch()
      expect(guard.releases).toBe(2)
    })

    it("keeps dropping caches the worker builds again: it would run out of memory instead", () => {
      const at = (ceiling: number | undefined, used: number) => {
        const { state, options } = heap({ used, live: used, released: 0.3 * (ceiling ?? 1) })
        const guard = createHeapGuard({ ...options, ceiling: ceiling ? () => ceiling : undefined })
        const releases: number[] = []
        for (let i = 0; i < 40; i++) {
          const before = guard.releases
          run(guard, state, 1, used)
          if (guard.releases !== before) releases.push(i)
        }
        return releases
      }
      // the budget is the limit, or close to it (as the adaptive pool's largest budget: 90%)
      expect(at(undefined, 0.8)).toEqual([0, 8, 16, 24, 32])
      expect(at(1.11, 0.8)).toEqual([0, 8, 16, 24, 32])
      // a budget far below the limit: when the heap is at 80% of the limit all the same
      expect(at(2, 1.6)).toEqual([0, 8, 16, 24, 32])
      // (…and not at 60% of the limit, where it is the budget's turn: see below)
      expect(at(2, 1.2)).toEqual([0])
    })

    it("checks a budget that was lowered by a tenth at once", () => {
      const { state, options } = heap({ used: 0.6, live: 0.6, released: 0.3 })
      const guard = createHeapGuard(options)
      run(guard, state, 1, 0.75)
      expect(guard.releases).toBe(1)
      // (3 batches after the release: not yet – unless the budget is lowered)
      run(guard, state, 2, 0.75)
      expect(guard.releases).toBe(1)
      guard.rescale(1 / 0.95)
      run(guard, state, 1, 0.75 / 0.95)
      expect(guard.releases).toBe(1)
      guard.rescale(1 / 0.94)
      run(guard, state, 1, 0.75 / 0.95 / 0.94)
      expect(guard.releases).toBe(2)
    })
  })

  describe("for a budget below the heap limit", () => {
    it("collects garbage at 70% of the budget, with room for garbage by the live heap", () => {
      expect(heapCollectAt(0)).toBe(0.7)
      expect(heapCollectAt(0.5)).toBe(0.7)
      expect(heapCollectAt(0.6)).toBe(0.75)
      // a heap that is nearly all live data is not collected for the garbage of a few pages
      expect(heapCollectAt(0.8)).toBeCloseTo(1)
      expect(heapCollectAt(1)).toBe(1.25)
    })

    it("drops caches at 70% of the budget, or 15% above what the worker needs", () => {
      // 15% above what the last release left, between 70% and 85%
      expect(heapReleaseAt(0)).toBe(0.7)
      expect(heapReleaseAt(0.3)).toBe(0.7)
      expect(heapReleaseAt(0.65)).toBeCloseTo(0.8)
      expect(heapReleaseAt(0.8)).toBe(0.85)
      // a worker that needs 80% of its budget (its heap came back to that after a release) keeps
      // its caches up to 95%
      expect(heapReleaseAt(0.3, 0.8, 2)).toBeCloseTo(0.95)
      expect(heapReleaseAt(0.3, 0.8, Infinity)).toBeCloseTo(0.95)
      expect(heapReleaseAt(0.3, 0.5, 2)).toBe(0.7)
      // …but not beyond 70% of the heap limit, or what it may hold (a fixed pool: 125%)
      expect(heapReleaseAt(0.3, 1.6, 2)).toBeCloseTo(1.4)
      expect(heapReleaseAt(0.3, 1.6, 4, 1.25)).toBe(1.25)
      expect(heapReleaseAt(0.3, 0.8, 4, 1.25)).toBeCloseTo(0.95)
      // the budget is the heap limit, or close to it: what the worker needs doesn't count
      expect(heapReleaseAt(0.3, 0.8)).toBe(0.7)
      expect(heapReleaseAt(0.3, 0.8, 1.11)).toBe(0.7)
      expect(heapReleaseAt(0.8, 0.9)).toBe(0.85)
    })

    it("keeps the caches a worker builds again", () => {
      // the caches are what the worker's queries need: 80% of its budget, dropped – and built
      // again by the next batch
      const { state, options } = heap({ used: 0.8, live: 0.8, released: 0.3 })
      const guard = createHeapGuard({ ...options, ceiling: () => 2 })
      guard.afterBatch()
      expect(guard.releases).toBe(1)
      for (let i = 0; i < 250; i++) {
        run(guard, state, 1, 0.8)
        run(guard, state, 1, 0.9, 0.8)
      }
      // not every 8 batches (63 times): the heap came back to where it was, so they stay – and no
      // collection is forced for the garbage on top of it
      expect(guard.releases).toBe(1)
      expect(guard.checks).toBe(3)
      // …until the heap grew 15% beyond that
      run(guard, state, 1, 1)
      expect(guard.releases).toBe(2)
      // it came back again, to 100%: now only from 115%, and not before 32 batches after the last
      run(guard, state, 20, 1)
      run(guard, state, 11, 1.3)
      expect(guard.releases).toBe(2)
      run(guard, state, 1, 1.3)
      expect(guard.releases).toBe(3)
    })

    it("drops them every 8 batches again after a release that lasted", () => {
      const { state, options } = heap({ used: 0.8, live: 0.8, released: 0.3 })
      const guard = createHeapGuard({ ...options, ceiling: () => 2 })
      guard.afterBatch()
      // it came back: the next release waits 16 batches, for a heap of 95%
      run(guard, state, 16, 0.8)
      run(guard, state, 1, 1)
      expect(guard.releases).toBe(2)
      // this one lasts: the heap stays at 30% for 64 batches
      run(guard, state, 64, 0.3)
      run(guard, state, 1, 0.75)
      expect(guard.releases).toBe(3)
      // (when the next one doesn't last, the one after it waits 16 batches again, not 64)
      run(guard, state, 14, 0.75)
      run(guard, state, 1, 0.95)
      expect(guard.releases).toBe(3)
      run(guard, state, 1, 0.95)
      expect(guard.releases).toBe(4)
    })

    it("learns the live heap from V8's own collections", () => {
      const { state, calls, options } = heap({ used: 0.65, live: 0.74, released: 0.3 })
      let seen: number | undefined = 0.5
      const guard = createHeapGuard({
        ...options,
        ceiling: () => 2,
        collected: () => {
          const value = seen
          seen = undefined
          return value
        },
      })
      // V8 collected: half the budget is live, the rest garbage since – no forced GC
      guard.afterBatch()
      expect(calls).toEqual([])
      expect(guard.live).toBe(0.5)
      // (at most what is in use now)
      seen = 0.9
      state.used = 0.6
      guard.afterBatch()
      expect(guard.live).toBe(0.6)
      // live data fills the heap by what V8's collection left: checked, then released
      seen = 0.74
      state.used = 0.76
      guard.afterBatch()
      expect(calls).toEqual(["gc", "release", "full gc"])
      // …and when a collection of V8's own shows the heap may be back, a check tells (once a
      // release would be due): it is, the caches stay
      seen = 0.72
      state.used = 0.74
      for (let i = 0; i < 30; i++) guard.afterBatch()
      expect(guard.releases).toBe(1)
      expect(calls).toEqual(["gc", "release", "full gc", "gc"])
    })

    it("spends at most 5% of the worker's time on forced collections", () => {
      let t = 0
      const state = { used: 0.75 }
      const guard = createHeapGuard({
        env: {},
        ratio: () => state.used,
        release: () => {},
        // (a second each – a large heap – and all of it is garbage)
        gc: () => {
          t += 1000
          state.used = 0.4
        },
        now: () => t,
        ceiling: () => 2,
      })
      guard.afterBatch()
      expect(guard.checks).toBe(1)
      expect(guard.forcedMs).toBe(1000)
      // 1 s of the first 10 s: no collection, although the heap fills up again
      for (t = 2000; t <= 10_000; t += 1000) {
        state.used = 0.75
        guard.afterBatch()
      }
      expect(guard.checks).toBe(1)
      expect(guard.skipped).toBe(9)
      // 1 s of 20 s: again
      t = 20_000
      guard.afterBatch()
      expect(guard.checks).toBe(2)
    })

    it("takes a release for one that lasted only when the heap was seen below what it was", () => {
      // (2 s of forced collections for the release: the next check is 35 s away)
      let t = 0
      const state = { used: 0.8 }
      const guard = createHeapGuard({
        env: {},
        ratio: () => state.used,
        release: () => {},
        gc: (full) => {
          t += 1000
          state.used = full ? 0.3 : 0.8
        },
        now: () => t,
        ceiling: () => 2,
      })
      guard.afterBatch()
      expect(guard.releases).toBe(1)
      // the caches are built again, and no check may tell for the next 100 batches
      for (let i = 0; i < 100; i++) {
        t += 100
        state.used = 0.8
        guard.afterBatch()
      }
      expect(guard.checks).toBe(2)
      // the first check that may: the heap came back, the caches stay
      t = 40_000
      for (let i = 0; i < 100; i++) {
        t += 100
        state.used = 0.8
        guard.afterBatch()
      }
      expect(guard.checks).toBe(3)
      expect(guard.releases).toBe(1)
    })

    it("follows a budget that changed", () => {
      const { state, calls, options } = heap({ used: 0.75, live: 0.4, released: 0.3 })
      const guard = createHeapGuard({ ...options, ceiling: () => 4 })
      guard.afterBatch()
      expect(guard.live).toBe(0.4)
      // the budget was halved: the live heap is 80% of it now – released at the next batch
      guard.rescale(2)
      expect(guard.live).toBe(0.8)
      run(guard, state, 1, 0.8)
      expect(calls).toEqual(["gc", "gc", "release", "full gc"])
      // the heap came back: 80% is what the worker needs – 107% of a budget cut by a quarter,
      // which is no reason for another release (95% of it would be one, had the need not followed)
      run(guard, state, 1, 0.8)
      guard.rescale(1 / 0.75)
      run(guard, state, 100, 0.8 / 0.75)
      expect(guard.releases).toBe(1)
    })
  })

  it("can be switched off or forced (tests)", () => {
    const modes = (mode: string) => {
      const guard = createHeapGuard({
        env: { GOATLY_HEAP_GUARD: mode },
        ratio: () => 0.1,
        release: () => {},
        gc: () => {},
      })
      for (let i = 0; i < 3; i++) guard.afterBatch()
      return guard.releases
    }
    expect(modes("off")).toBe(0)
    expect(modes("always")).toBe(3)
  })

  it("tells what a release is for: the heap limit, a budget below it, or the test mode", () => {
    /** the rules of the releases of a heap that stays at `used` × its budget, all live data */
    const rules = (used: number, ceiling?: number, env: Record<string, string> = {}) => {
      const seen = new Set<string>()
      const guard = createHeapGuard({
        env,
        ratio: () => used,
        release: (rule) => seen.add(rule),
        gc: () => {},
        ...(ceiling === undefined ? {} : { ceiling: () => ceiling }),
      })
      for (let i = 0; i < 200; i++) guard.afterBatch()
      return [...seen]
    }
    // the budget is the heap limit (no ceiling given, Bun's 1, or close to it)
    expect(rules(0.9)).toEqual(["limit"])
    expect(rules(0.9, 1)).toEqual(["limit"])
    expect(rules(0.9, 1.2)).toEqual(["limit"])
    // a budget at half the limit: a release for the budget – the worker keeps its engine (see
    // releaseDropsEngine) – until the heap fills the limit itself
    expect(rules(0.9, 2)).toEqual(["budget"])
    expect(rules(1.8, 2)).toContain("limit")
    expect(rules(0.9, 2, { GOATLY_HEAP_GUARD: "always" })).toEqual(["always"])
  })
})

describe("a query worker's engine", () => {
  const MB = 1024 * 1024
  const GB = 1024 * MB
  /** what the size check does after batches that leave the engine at these `sizes` (GiB): dropped? */
  const run = (sizes: number[]) => {
    const check = createEngineSizeGuard(3 * GB)
    return sizes.map((size) => check(size * GB, () => true))
  }
  /**
   * a release of the worker's heap guard by `rule` for an engine that holds `handles` JS values:
   * whether it tells that the engine was dropped, and what it called (by name: their order is no
   * rule). `inUse`: a query runs, the engine can't be dropped
   */
  const release = (rule: ReleaseRule, handles: number, runtime: "node" | "bun", inUse = false) => {
    const calls: string[] = []
    const dropped = releaseForHeap(
      rule,
      {
        handles,
        // (like the worker's: the bytes that are back, 0 when it could not)
        dropEngine: () => {
          calls.push("dropEngine")
          return inUse ? 0 : 64 * MB
        },
        clearEngineCaches: () => calls.push("clearEngineCaches"),
        releaseCaches: () => calls.push("releaseCaches"),
        trimStore: () => calls.push("trimStore"),
      },
      runtime,
    )
    return { dropped, calls: calls.sort() }
  }

  it("projects what a load will still take without the memory's last step: it grows in steps", () => {
    /** an engine's memory that grows like its allocator's: by a sixteenth, at least 1 MiB */
    const load = (startMb: number, freeMb: number, nodeKb: number, total: number) => {
      const before = startMb * MB
      let size = before
      let used = before - freeMb * MB
      const reports: { read: number; aheadMb: number; trueMb: number; stepMb: number }[] = []
      for (let read = 1; read <= total; read++) {
        used += nodeKb * 1024
        while (used > size) size += Math.max(MB, size / 16)
        if (read % 2000) continue
        reports.push({
          read,
          aheadMb: engineLoadAheadBytes({ before, now: size, read, total }) / MB,
          // (what the memory will still grow by, and its last step: part of that may be free)
          trueMb: Math.max(0, used + (total - read) * nodeKb * 1024 - size) / MB,
          stepMb: Math.max(MB, size / 17) / MB,
        })
      }
      return { reports, grewMb: (size - before) / MB }
    }
    // a type of 298,000 nodes into an engine that holds 600 MB already: its first step of 40 MB
    // after 2,000 nodes is no 6 GB to come
    const second = load(600, 0.5, 1.5, 298_000)
    expect(second.grewMb).toBeGreaterThan(400)
    expect(Math.max(...second.reports.map((r) => r.aheadMb))).toBeLessThan(second.grewMb)
    // never more than the nodes still to come take – what the memory will grow by, and at most
    // the step it just took…
    for (const r of second.reports) expect(r.aheadMb).toBeLessThanOrEqual(r.trueMb + r.stepMb)
    // …and most of it once a tenth is loaded
    const tenth = second.reports.find((r) => r.read >= 30_000)!
    expect(tenth.aheadMb).toBeGreaterThan(0.6 * tenth.trueMb)
    // a fresh engine: close from the start
    const first = load(12, 0, 1.5, 400_000)
    const early = first.reports.find((r) => r.read >= 10_000)!
    expect(early.aheadMb).toBeGreaterThan(0.8 * early.trueMb)
    expect(early.aheadMb).toBeLessThanOrEqual(early.trueMb + early.stepMb)
    // nothing to come once every node is read, or before anything was
    expect(first.reports.at(-1)!.aheadMb).toBe(0)
    expect(engineLoadAheadBytes({ before: 0, now: 64 * MB, read: 0, total: 10 })).toBe(0)
  })

  it("is dropped for its size at 3 GiB – not again after every batch when one batch fills it", () => {
    // types pile up over the batches: dropped at 3 GiB, and at 3 GiB again
    expect(run([1, 2, 3.1, 0.5, 1.5, 3, 0.4])).toEqual([
      false,
      false,
      true,
      false,
      false,
      true,
      false,
    ])
    // what one batch reads takes 3.2 GiB: dropped once – then only at 3.6 GiB, half of what is
    // left to 4 GiB (before: every batch dropped and loaded the same nodes)
    expect(run([3.2, 3.2, 3.2, 3.2, 3.4, 3.6, 3.2, 3.2])).toEqual([
      true,
      false,
      false,
      false,
      false,
      true,
      false,
      false,
    ])
    // a batch that needs less afterwards (1 GiB): the mark comes down from 3.6 GiB again – an
    // engine of 3.1 GiB is dropped (how far down it comes: see the next test)
    expect(run([3.2, 3.2, 3.7, 1, 3.1])).toEqual([true, false, true, false, true])
    // batches that only render in between (no engine: its size is 0) tell nothing
    expect(run([3.2, 0, 0, 3.2, 0, 3.2, 3.6])).toEqual([
      true,
      false,
      false,
      false,
      false,
      false,
      true,
    ])
    // an engine that could not be dropped (a query runs) is tried again
    const check = createEngineSizeGuard(3 * GB)
    expect(check(3.1 * GB, () => false)).toBe(false)
    expect(check(3.1 * GB, () => true)).toBe(true)
  })

  it("is never dropped below 3 GiB: after a drop the mark is halfway to 4 GiB only where that is more", () => {
    // 0.5 GiB loaded again after a drop: halfway to 4 GiB is 2.25 GiB – an engine of 2.5 and of
    // 2.9 GiB stays, it has room for a batch yet
    expect(run([3.1, 0.5, 2.5, 2.9, 3])).toEqual([true, false, false, false, true])
    // the same after a drop at a mark that had moved up (3.6 GiB): with 1 GiB loaded again it is
    // back at 3 GiB, not at 2.5 GiB
    expect(run([3.2, 3.2, 3.7, 1, 2.8, 3])).toEqual([true, false, true, false, false, true])
    // (2.5 GiB loaded again: halfway is 3.25 GiB – the mark moves up for an engine that one batch
    // fills to more than 2 GiB, not only from 3 GiB on)
    expect(run([3.1, 2.5, 3.1, 3.2, 3.25])).toEqual([true, false, false, false, true])
  })

  it("is dropped with a release only where the heap itself runs out, never for a budget", () => {
    expect(releaseDropsEngine("budget", 5000, "node")).toBe(false)
    expect(releaseDropsEngine("limit", 999, "node")).toBe(false)
    expect(releaseDropsEngine("limit", 1000, "node")).toBe(true)
    // (Bun's "limit" is its budget: a thread has no heap limit there)
    expect(releaseDropsEngine("limit", 5000, "bun")).toBe(false)
    expect(releaseDropsEngine("always", 0, "node")).toBe(true)
    expect(releaseDropsEngine("always", 0, "bun")).toBe(true)
  })

  it("is not even asked for by a release for a budget, whatever it holds: the caches and the store go", () => {
    // (its nodes are not in the heap, and the next query would load them again: workers that
    // dropped it for their budgets took 28.6 s for a step of 16.2 s)
    for (const runtime of ["node", "bun"] as const)
      for (const handles of [0, 999, 1000, 5000, 1e6])
        expect(release("budget", handles, runtime)).toEqual({
          dropped: false,
          calls: ["releaseCaches", "trimStore"],
        })
  })

  it("is dropped by a release at the heap limit from 1000 JS values on (Node), and by the test mode's", () => {
    // (the caches and the store are released with or without it)
    const kept = { dropped: false, calls: ["releaseCaches", "trimStore"] }
    const gone = { dropped: true, calls: ["dropEngine", "releaseCaches", "trimStore"] }
    expect(release("limit", 999, "node")).toEqual(kept)
    expect(release("limit", 1000, "node")).toEqual(gone)
    // (Bun's "limit" is its budget: a thread has no heap limit there)
    expect(release("limit", 5000, "bun")).toEqual(kept)
    // GOATLY_HEAP_GUARD=always drops everything, on either runtime
    expect(release("always", 0, "node")).toEqual(gone)
    expect(release("always", 0, "bun")).toEqual(gone)
  })

  it("counts as dropped only when it could be: the test mode clears the caches of one in use instead", () => {
    const asked = ["dropEngine", "releaseCaches", "trimStore"]
    // at the heap limit an engine in use stays as it is – and the worker counts no drop
    expect(release("limit", 1000, "node", true)).toEqual({ dropped: false, calls: asked })
    // the test mode drops everything: of an engine in use its caches at least
    expect(release("always", 0, "node", true)).toEqual({
      dropped: false,
      calls: ["clearEngineCaches", ...asked],
    })
    // (for a budget it is not touched, in use or not)
    expect(release("budget", 5000, "node", true)).toEqual({
      dropped: false,
      calls: ["releaseCaches", "trimStore"],
    })
  })
})

describe("watchGarbageCollections", () => {
  it("reports V8's own collections of the thread, not the forced ones", async () => {
    const seen: Array<{ start: number; ms: number; major: boolean }> = []
    const watch = watchGarbageCollections((collection) => seen.push(collection))
    try {
      const from = performance.now()
      // garbage of the young generation: V8 collects it on its own
      let keep: unknown[] = []
      for (let i = 0; i < 400; i++) keep = Array.from({ length: 20_000 }, (_, k) => ({ k, i }))
      expect(keep.length).toBe(20_000)
      const to = performance.now()
      // (reported when the event loop turns)
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(seen.length).toBeGreaterThan(0)
      for (const collection of seen) expect(collection.ms).toBeGreaterThan(0)
      // timed on the thread's clock: they began while the garbage was made
      expect(seen[0]!.start).toBeGreaterThanOrEqual(from)
      expect(seen[0]!.start).toBeLessThan(to)
      // forced collections of the old generation are not reported (a full one is not flagged as
      // forced: it is known by when it ran)
      const majors = seen.filter((collection) => collection.major).length
      collectGarbage(false)
      collectGarbage(true)
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(seen.filter((collection) => collection.major).length).toBe(majors)
    } finally {
      watch.close()
    }
    expect(typeof threadCpuMs()).toMatch(/number|undefined/)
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
