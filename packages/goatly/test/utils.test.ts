import { execFileSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import fs, { realpathSync } from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import vm from "node:vm"
import { describe, expect, it, vi } from "vitest"
import { execFile } from "./exec"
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
  collectGarbage,
  createHeapGuard,
  followHeapGrowing,
  heapCollectAt,
  heapGrowingNow,
  heapGrowingPercent,
  heapRatio,
  heapReleaseAt,
  heapText,
  maxOldSpaceSizeArg,
  nodeDefaultHeapMb,
  outOfMemoryHint,
  parseVmStatAvailableMb,
  planQueryWorkers,
  planRenderWorkers,
  planRenderWorkersFreed,
  planWorkerHeap,
  setHeapGrowing,
  threadCpuMs,
  totalMemoryMb,
  userHeapLimit,
  watchGarbageCollections,
  workerLimitMb,
  workerResourceLimits,
  workerYoungGenerationMb,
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
    // (a class named like a key of Object.prototype)
    const named = {
      valueOf: class {
        a = 1
      },
    }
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
        boxed: [
          new Number(5),
          new String("str"),
          new Boolean(false),
          Object(1n),
          Object(Symbol("s")),
        ],
        ownToString: Object.assign(new Foo(), { toString: "not a function" }),
        // (not a typed array to node-object-hash 2; Node 24+)
        float16: "Float16Array" in globalThis ? new (globalThis as any).Float16Array([1.5]) : null,
      },
      // (values in maps and sets, which are written by `stringify` alone)
      inCollections: {
        map: new Map<unknown, unknown>([
          ["nullPrototype", Object.assign(Object.create(null), { b: 1, a: "x" })],
          ["hashable", new WithHash()],
          ["sparse", sparse],
          ["object", { b: [1, { d: undefined, c: null }], a: new Date(1) }],
          ["nested", new Map<unknown, unknown>([[new Set([2, 1]), [3n, Symbol("s")]]])],
          [new Uint8Array([2, 1]), new Foo()],
          ["fn", (a: number) => a],
          ["otherRealm", vm.runInNewContext("[{ b: 1, a: 2 }]")],
        ]),
        set: new Set<unknown>([
          Object.create(null),
          Object.assign(Object.create(null), { a: 1 }),
          new MyArray(),
          [undefined, null, onlyHoles],
          { b: [1], a: new WithHash() },
          new Float64Array([0.5]),
        ]),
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
      objectPrototypeName: new named.valueOf(),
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
      const out = execFile(process.execPath, ["--input-type=module", "-e", script], {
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

  it("takes only Gatsby's file suffixes for files, not every dot", () => {
    // the results of gatsby-page-utils@3.16.1's applyTrailingSlashOption
    for (const file of ["/a.html", "/a.json", "/a.js", "/a.map", "/a.txt", "/a.xml", "/a.pdf"])
      for (const option of ["always", "never", "ignore"] as const)
        expect(applyTrailingSlashOption(file, option)).toBe(file)
    for (const page of ["/blog/release-10.0", "/docs/v1.2", "/node.jsx", "/a.HTML", "/photo.png"]) {
      expect(applyTrailingSlashOption(page, "always")).toBe(`${page}/`)
      expect(applyTrailingSlashOption(`${page}/`, "always")).toBe(`${page}/`)
      expect(applyTrailingSlashOption(`${page}/`, "never")).toBe(page)
      expect(applyTrailingSlashOption(page, "ignore")).toBe(page)
      expect(applyTrailingSlashOption(`${page}/`, "ignore")).toBe(`${page}/`)
    }
  })

  it("redirects develop requests to the trailingSlash form, never to another host", () => {
    expect(trailingSlashRedirect("/about", "always")).toBe("/about/")
    expect(trailingSlashRedirect("/about/", "never")).toBe("/about")
    expect(trailingSlashRedirect("/about/", "always")).toBeNull()
    expect(trailingSlashRedirect("/about", "ignore")).toBeNull()
    // a path with a dot may be a file: no slash is added (like Gatsby's dev server)
    for (const p of ["/x.png", "/docs/intro.html", "/blog/release-10.0"])
      expect(trailingSlashRedirect(p, "always")).toBeNull()
    expect(trailingSlashRedirect("/v1.2/about", "always")).toBe("/v1.2/about/")
    expect(trailingSlashRedirect("/blog/release-10.0/", "never")).toBe("/blog/release-10.0")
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
    })
    expect(copy.count).toBe(2)
    expect(copy.heap.limitMb).toBeGreaterThanOrEqual(Math.ceil(copy.perWorkerMb * 1.5))
    // shared store: small workers – which still get at least Node's default heap limit
    const shared = planQueryWorkers({
      ...machine,
      wanted: 3,
      heapUsedMb: 3000,
      sharedDatastore: true,
      availableMb: 9000,
    })
    expect(shared.count).toBe(3)
    expect(shared.perWorkerMb).toBe(512)
    expect(shared.heap.limitMb).toBeGreaterThanOrEqual(2096)
    // what the site's workers needed in the last build replaces the default
    const learned = planQueryWorkers({
      ...machine,
      wanted: 8,
      heapUsedMb: 3000,
      sharedDatastore: true,
      learnedNeedMb: 300,
      availableMb: 3500,
    })
    expect(learned.perWorkerMb).toBe(300)
    expect(learned.count).toBe(8)
    // (not with a store every worker copies: its estimate is the data layer's size)
    const copied = planQueryWorkers({
      ...machine,
      wanted: 3,
      heapUsedMb: 3000,
      sharedDatastore: false,
      learnedNeedMb: 300,
      availableMb: 10000,
    })
    expect(copied.perWorkerMb).toBe(copy.perWorkerMb)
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
      youngMb: 192,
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
      youngMb: 192,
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
      youngMb: 96,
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
      youngMb: 192,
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

  it("sizes the young generation of workers by their share of the free memory", () => {
    const heap = (workers: number, availableMb: number, more: object = {}) =>
      planWorkerHeap({ ...machine, workers, availableMb, ...more })
    // 2 GB or more to itself: 192 MB, 1 GB: 96 MB, less: V8's default
    expect(heap(3, 12500).youngMb).toBe(192)
    expect(heap(3, 1024 + 4 * 2048).youngMb).toBe(192)
    expect(heap(3, 1024 + 4 * 2047).youngMb).toBe(96)
    expect(heap(3, 1024 + 4 * 1024).youngMb).toBe(96)
    expect(heap(3, 1024 + 4 * 1023).youngMb).toBeUndefined()
    expect(heap(15, 8192).youngMb).toBeUndefined()
    // (by the memory that is there, not by what a worker that copies the data layer needs)
    expect(heap(3, 4000, { minMb: 6009 }).youngMb).toBeUndefined()
    // also with a heap limit the user chose
    expect(heap(3, 3000, { env: { GOATLY_WORKER_HEAP_MB: "700" } }).youngMb).toBeUndefined()
    expect(heap(3, 12500, { env: { GOATLY_WORKER_HEAP_MB: "700" } }).youngMb).toBe(192)
    // GOATLY_WORKER_YOUNG_MB sets it (0: V8's default); a semi-space size chosen for Node stays
    expect(heap(3, 3000, { env: { GOATLY_WORKER_YOUNG_MB: "128" } }).youngMb).toBe(128)
    expect(heap(3, 12500, { env: { GOATLY_WORKER_YOUNG_MB: "0" } }).youngMb).toBeUndefined()
    expect(
      heap(3, 12500, { env: { NODE_OPTIONS: "--max-semi-space-size=32" } }).youngMb,
    ).toBeUndefined()
    expect(heap(3, 12500, { execArgv: ["--max_semi_space_size=32"] }).youngMb).toBeUndefined()
    expect(workerYoungGenerationMb(4096, {}, [])).toBe(192)
    expect(workerYoungGenerationMb(1500, {}, [])).toBe(96)
    expect(workerYoungGenerationMb(900, {}, [])).toBeUndefined()
    // ... and by the pages a worker builds, when they are known: a small build keeps V8's default
    expect(workerYoungGenerationMb(4096, {}, [], 2000)).toBe(192)
    expect(workerYoungGenerationMb(4096, {}, [], 1999)).toBeUndefined()
    expect(workerYoungGenerationMb(4096, { GOATLY_WORKER_YOUNG_MB: "64" }, [], 10)).toBe(64)
    expect(heap(3, 12500, { pages: 6000 }).youngMb).toBe(192)
    expect(heap(3, 12500, { pages: 5999 }).youngMb).toBeUndefined()
    expect(heap(3, 12500, { pages: 0 }).youngMb).toBeUndefined()

    // the workers' resourceLimits
    expect(workerResourceLimits(heap(3, 12500), 2869)).toEqual({
      resourceLimits: { maxOldGenerationSizeMb: 2869, maxYoungGenerationSizeMb: 192 },
    })
    expect(workerResourceLimits(heap(3, 3000), 2096)).toEqual({
      resourceLimits: { maxOldGenerationSizeMb: 2096 },
    })
    expect(workerResourceLimits(heap(3, 12500), undefined)).toEqual({})
    // (Bun ignores them)
    const bun = planWorkerHeap({ ...machine, runtime: "bun", workers: 3, availableMb: 12500 })
    expect(bun.youngMb).toBeUndefined()
    expect(workerResourceLimits(bun, bun.limitMb)).toEqual({})
    expect(heapText(heap(3, 12500))).toBe("heap limit 2869 MB, young generation 192 MB (default)")
  })

  it("lets heaps grow further while memory is plentiful", () => {
    // 4 times what the build uses, and 2 GB: 100%, else 50%
    expect(heapGrowingPercent(12000, 300, 50, {})).toBe(100)
    expect(heapGrowingPercent(12000, 3000, 50, {})).toBe(100)
    expect(heapGrowingPercent(11999, 3000, 50, {})).toBe(50)
    expect(heapGrowingPercent(2047, 100, 50, {})).toBe(50)
    expect(heapGrowingPercent(2048, 100, undefined, {})).toBe(100)
    // back to 50% below 3 times, or 1.5 GB (no flapping in between)
    expect(heapGrowingPercent(9500, 3000, 100, {})).toBe(100)
    expect(heapGrowingPercent(8999, 3000, 100, {})).toBe(50)
    expect(heapGrowingPercent(9500, 3000, 50, {})).toBe(50)
    expect(heapGrowingPercent(1600, 100, 100, {})).toBe(100)
    expect(heapGrowingPercent(1535, 100, 100, {})).toBe(50)
    // GOATLY_HEAP_GROWING_PERCENT fixes it (0: V8's own growth)
    for (const [setting, percent] of [
      ["30", 30],
      ["0", 0],
      ["200", 200],
    ] as const) {
      const env = { GOATLY_HEAP_GROWING_PERCENT: setting }
      expect(heapGrowingPercent(12000, 300, 50, env)).toBe(percent)
      expect(heapGrowingPercent(500, 3000, 100, env)).toBe(percent)
    }
    expect(heapGrowingPercent(12000, 300, 50, { GOATLY_HEAP_GROWING_PERCENT: " " })).toBe(100)
  })

  it("follows the free memory with the heap growth for as long as a build runs", () => {
    const saved = process.env.GOATLY_HEAP_GROWING_PERCENT
    delete process.env.GOATLY_HEAP_GROWING_PERCENT
    vi.useFakeTimers()
    let memory = { availMb: 12000, ownMb: 300 }
    let clock = 0
    const changes: number[] = []
    const follower = followHeapGrowing({
      intervalMs: 1000,
      sample: () => memory,
      now: () => clock,
      onChange: (percent) => changes.push(percent),
    })
    try {
      // plentiful: heaps may grow by 100%
      vi.advanceTimersByTime(1000)
      expect(heapGrowingNow()).toBe(100)
      // the build grows, with no query workers and no governor (the main thread builds the
      // pages): 3.2 GB free of 4 GB, the build holds 1.1 GB – back to 50%
      memory = { availMb: 2900, ownMb: 1100 }
      vi.advanceTimersByTime(1000)
      expect(heapGrowingNow()).toBe(50)
      // (and up again only when memory is plentiful)
      memory = { availMb: 3600, ownMb: 1000 }
      vi.advanceTimersByTime(1000)
      expect(heapGrowingNow()).toBe(50)
      memory = { availMb: 9000, ownMb: 1000 }
      vi.advanceTimersByTime(1000)
      expect(heapGrowingNow()).toBe(100)
      expect(changes).toEqual([100, 50, 100])

      // where the governor of the query workers sets it, it has the say: it calls memory short
      // though the numbers look plentiful
      expect(setHeapGrowing({ availMb: 9000, ownMb: 1000 }, true)).toBe(50)
      vi.advanceTimersByTime(1000)
      expect(heapGrowingNow()).toBe(50)
      // ... until it has not been heard of for a while (its workers are done)
      vi.advanceTimersByTime(3000)
      expect(heapGrowingNow()).toBe(100)

      // a loop that keeps the event loop from its timers (page queries in the main thread) asks
      // for a look itself: one a second
      memory = { availMb: 2000, ownMb: 1500 }
      clock += 999
      follower.check()
      expect(heapGrowingNow()).toBe(100)
      clock += 1
      follower.check()
      expect(heapGrowingNow()).toBe(50)
      expect(changes).toEqual([100, 50, 100, 100, 50])
    } finally {
      follower.stop()
      const timers = vi.getTimerCount()
      vi.useRealTimers()
      if (saved !== undefined) process.env.GOATLY_HEAP_GROWING_PERCENT = saved
      // after the build nothing follows the memory: the default growth
      expect(timers).toBe(0)
      expect(heapGrowingNow()).toBe(50)
    }
  })

  it("leaves a heap growth the user set alone", () => {
    const saved = process.env.GOATLY_HEAP_GROWING_PERCENT
    process.env.GOATLY_HEAP_GROWING_PERCENT = "70"
    vi.useFakeTimers()
    const follower = followHeapGrowing({
      intervalMs: 1000,
      sample: () => ({ availMb: 100, ownMb: 3000 }),
    })
    try {
      vi.advanceTimersByTime(1000)
      expect(heapGrowingNow()).toBe(70)
      expect(setHeapGrowing({ availMb: 100, ownMb: 3000 }, true)).toBeUndefined()
    } finally {
      follower.stop()
      vi.useRealTimers()
      expect(heapGrowingNow()).toBe(70)
      if (saved === undefined) delete process.env.GOATLY_HEAP_GROWING_PERCENT
      else process.env.GOATLY_HEAP_GROWING_PERCENT = saved
    }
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

  it("plans render workers without what the main thread holds for nothing, when that adds one", () => {
    /** `capacity` MB of which this process holds `own`; `back`: what it gives back when asked */
    const plan = (
      capacity: number,
      own: number,
      back = 0,
      options: Partial<Parameters<typeof planRenderWorkersFreed>[0]> = {},
    ) => {
      let freed = 0
      let samples = 0
      const { count, heap } = planRenderWorkersFreed(
        { ...machine, runtime: "node", wanted: 3, batches: 300, pages: 9600, ...options },
        () => {
          freed++
          own -= back
        },
        () => {
          samples++
          return { availMb: capacity - own, ownMb: own }
        },
      )
      return { count, youngMb: heap.youngMb, limitMb: heap.limitMb, freed, samples }
    }
    // memory to spare: the first plan stands – nothing is freed, the memory is read once
    expect(plan(14000, 1100, 900)).toEqual({
      count: 3,
      youngMb: 192,
      limitMb: 2969,
      freed: 0,
      samples: 1,
    })
    // 2 GB of which the main thread holds 1.1 GB, 0.9 GB of it for nothing: three workers, where
    // none fits beside it
    expect(planRenderWorkers({ ...machine, wanted: 3, batches: 300, availableMb: 948 }).count).toBe(
      1,
    )
    expect(plan(2048, 1100, 900)).toEqual({
      count: 3,
      youngMb: undefined,
      limitMb: 2096,
      freed: 1,
      samples: 2,
    })
    // (as many as fit into what really came back)
    expect(plan(2048, 1100, 300)).toMatchObject({ count: 1, freed: 1 })
    expect(plan(2048, 1100, 600)).toMatchObject({ count: 2, freed: 1 })
    expect(plan(2048, 1100, 900, { env: { GOATLY_WORKER_HEAP_MB: "700" } }).count).toBe(3)
    // too little whatever came back (a container of 1 GB): nothing is freed
    expect(plan(1024, 600, 500)).toMatchObject({ count: 1, freed: 0 })
    expect(plan(1535, 600, 500).freed).toBe(0)
    expect(plan(1536, 600, 500).freed).toBe(1)
    // only the number of workers decides: not a larger young generation, nor (Bun) a larger budget
    expect(plan(9900, 900, 800)).toMatchObject({ count: 3, youngMb: 96, freed: 0 })
    expect(plan(9900, 900, 800, { runtime: "bun" })).toMatchObject({ count: 3, freed: 0 })
    // (the most there can be: as many as wanted, one per batch)
    expect(plan(2600, 1000, 800, { wanted: 8, batches: 2 })).toMatchObject({ count: 2, freed: 0 })
    expect(plan(2400, 1000, 800, { wanted: 8, batches: 2 })).toMatchObject({ count: 2, freed: 1 })
    expect(plan(2048, 300, 200, { wanted: 2 })).toMatchObject({ count: 2, freed: 0 })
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
    // (Node: V8's heap and limit of this thread – or a budget below the limit)
    const node = heapRatio(undefined, "node", usage(1e6, 1e6))
    expect(node).toBeGreaterThan(0)
    expect(node).toBeLessThan(1)
    // (a budget above the limit: the limit)
    expect(heapRatio(1e9, "node", usage(1e6, 1e6))).toBeLessThan(1)
    // (1 MB: any thread uses more)
    expect(heapRatio(1, "node", usage(1e6, 1e6))).toBeGreaterThan(1)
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
      // (what the heap has to hold, as far as it is known: what the release left)
      expect([guard.left, guard.rebound]).toEqual([0.3, 0])
      // it came back: the next release waits 16 batches, for a heap of 95%
      run(guard, state, 16, 0.8)
      expect([guard.left, guard.rebound]).toEqual([0.3, 0.8])
      run(guard, state, 1, 1)
      expect(guard.releases).toBe(2)
      // this one lasts: the heap stays at 30% for 64 batches
      run(guard, state, 64, 0.3)
      expect([guard.left, guard.rebound]).toEqual([0.3, 0])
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
      await expect.poll(() => seen.length).toBeGreaterThan(0)
      for (const collection of seen) expect(collection.ms).toBeGreaterThan(0)
      // timed on the thread's clock: they began while the garbage was made
      expect(seen[0]!.start).toBeGreaterThanOrEqual(from)
      expect(seen[0]!.start).toBeLessThan(to)
      // forced collections of the old generation are not reported (a full one is not flagged as
      // forced: it is known by when it ran)
      const majors = seen.filter((collection) => collection.major).length
      collectGarbage(false)
      collectGarbage(true)
      // (a collection would be reported within a turn of the event loop)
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
    const out = execFile(process.execPath, [
      "--max-old-space-size=4000",
      "--input-type=module",
      "-e",
      script,
    ])
    expect(Number(out.trim())).toBeLessThan(1000)
  })
})
