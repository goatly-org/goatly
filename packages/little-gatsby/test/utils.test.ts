import { execFileSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import fs, { realpathSync } from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import vm from "node:vm"
import { describe, expect, it } from "vitest"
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
  createHeapGuard,
  heapRatio,
  heapText,
  maxOldSpaceSizeArg,
  nodeDefaultHeapMb,
  outOfMemoryHint,
  parseVmStatAvailableMb,
  planQueryWorkers,
  planRenderWorkers,
  planWorkerHeap,
  shouldReleaseHeap,
  totalMemoryMb,
  userHeapLimit,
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-md5-file-"))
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-md5-file-"))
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
  })

  it("takes the worker heap limit from LITTLE_GATSBY_WORKER_HEAP_MB", () => {
    const plan = planQueryWorkers({
      ...machine,
      env: { LITTLE_GATSBY_WORKER_HEAP_MB: "900" },
      wanted: 2,
      heapUsedMb: 100,
      sharedDatastore: true,
      availableMb: 9000,
    })
    expect(plan.heap).toEqual({
      limitMb: 900,
      ladder: [900, 900, 900],
      source: "LITTLE_GATSBY_WORKER_HEAP_MB",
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
    expect(heap(3, 12500, { env: { LITTLE_GATSBY_HEAP_GROWING_PERCENT: "0" } }).limitMb).toBe(2096)
    expect(heap(3, 12500, { env: { LITTLE_GATSBY_HEAP_LIMIT: "off" } }).limitMb).toBe(2096)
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
    expect(heap({ LITTLE_GATSBY_RESPAWNED: "1" }, ["--max-old-space-size=10255"])).toMatchObject({
      limitMb: 2869,
      source: "default",
    })
    expect(heap({ LITTLE_GATSBY_RESPAWNED: "1", LITTLE_GATSBY_HEAP_LIMIT: "3000" })).toMatchObject({
      limitMb: 3000,
      source: "LITTLE_GATSBY_HEAP_LIMIT",
    })
    // LITTLE_GATSBY_WORKER_HEAP_MB wins – also below Node's default
    const workers = heap({
      NODE_OPTIONS: "--max-old-space-size=3000",
      LITTLE_GATSBY_WORKER_HEAP_MB: "700",
    })
    expect(workers).toMatchObject({ limitMb: 700, source: "LITTLE_GATSBY_WORKER_HEAP_MB" })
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
    expect(userHeapLimit({ LITTLE_GATSBY_HEAP_LIMIT: "off" }, [])).toBeUndefined()
    expect(nodeDefaultHeapMb({ LITTLE_GATSBY_NODE_HEAP_MB: "4144" }, [])).toBe(4144)
    // the bin restarted Node and didn't say: V8's formula for this machine
    const formula = nodeDefaultHeapMb({ LITTLE_GATSBY_RESPAWNED: "1" }, [])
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
      env: { LITTLE_GATSBY_WORKER_HEAP_START_MB: "256" },
      workers: 2,
      availableMb: 12500,
    })
    expect(start.ladder).toEqual([256, 512, 10303])
    // a limit the user chose stays
    const fixed = planWorkerHeap({
      ...machine,
      env: { LITTLE_GATSBY_WORKER_HEAP_MB: "700" },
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
    expect(hint({})).toMatch(/LITTLE_GATSBY_WORKER_HEAP_MB=<MB> sets/)
    expect(hint({ LITTLE_GATSBY_WORKER_HEAP_MB: "700" })).toMatch(
      /LITTLE_GATSBY_WORKER_HEAP_MB: raise it/,
    )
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
    for (const env of [
      { LITTLE_GATSBY_HEAP_LIMIT: "off" },
      { LITTLE_GATSBY_HEAP_GROWING_PERCENT: "0" },
    ])
      expect(planWorkerHeap({ ...bun, env, workers: 3, availableMb: 12500 }).limitMb).toBe(2869)
    // (Node keeps its limits and replacement ladder)
    expect(planWorkerHeap({ ...machine, workers: 3, availableMb: 12500 }).soft).toBeUndefined()
  })

  it("takes budgets the user chose from little-gatsby's variables only: Bun ignores V8's flags", () => {
    const heap = (env: NodeJS.ProcessEnv, execArgv: string[] = []) =>
      planWorkerHeap({ ...bun, env, execArgv, workers: 3, availableMb: 12500 })
    expect(heap({ NODE_OPTIONS: "--max-old-space-size=3000" })).toMatchObject({
      limitMb: 2869,
      source: "default",
    })
    expect(heap({}, ["--max-old-space-size=3000"])).toMatchObject({ limitMb: 2869 })
    expect(heap({ LITTLE_GATSBY_HEAP_LIMIT: "3000" })).toEqual({
      limitMb: 3000,
      ladder: [3000, 3000, 3000],
      source: "LITTLE_GATSBY_HEAP_LIMIT",
      soft: true,
    })
    expect(heap({ LITTLE_GATSBY_WORKER_HEAP_MB: "700" })).toMatchObject({
      limitMb: 700,
      source: "LITTLE_GATSBY_WORKER_HEAP_MB",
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
    expect(outOfMemoryHint(heap)).toMatch(/LITTLE_GATSBY_RENDER_WORKERS/)
  })
})

describe("query workers' heap guard", () => {
  it("drops caches at 70% heap use, above what the last release left, rarely unless at 85%", () => {
    expect(shouldReleaseHeap(0.69, 0, Infinity, 8)).toBe(false)
    expect(shouldReleaseHeap(0.7, 0, 8, 8)).toBe(true)
    expect(shouldReleaseHeap(0.75, 0, 3, 8)).toBe(false)
    expect(shouldReleaseHeap(0.86, 0.6, 0, 8)).toBe(true)
    expect(shouldReleaseHeap(0.75, 0.65, 8, 8)).toBe(false)
    expect(shouldReleaseHeap(0.81, 0.65, 8, 8)).toBe(true)
    // nothing left to free at 85%: not on every batch
    expect(shouldReleaseHeap(0.86, 0.8, 0, 16, true)).toBe(false)
    expect(shouldReleaseHeap(0.86, 0.8, 16, 16, true)).toBe(true)
    // (checks spaced out because the pressure was garbage: 85% still counts at once)
    expect(shouldReleaseHeap(0.86, 0.5, 0, 64, false)).toBe(true)
  })

  it("collects garbage first and drops caches only when the heap stays full", () => {
    /** heap in use; what a plain GC and what a release (+ a full GC) leave */
    let used = 0.75
    let afterGc = 0.4
    let afterRelease = 0.3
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
    // live data fills the heap: the caches are dropped
    used = 0.75
    afterGc = 0.74
    for (let i = 0; i < 16; i++) guard.afterBatch()
    expect(calls).toEqual(["gc", "gc", "release", "full gc"])
    expect(guard.releases).toBe(1)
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

  it("can be switched off or forced (tests)", () => {
    const run = (mode: string) => {
      const guard = createHeapGuard({
        env: { LITTLE_GATSBY_HEAP_GUARD: mode },
        ratio: () => 0.1,
        release: () => {},
        gc: () => {},
      })
      for (let i = 0; i < 3; i++) guard.afterBatch()
      return guard.releases
    }
    expect(run("off")).toBe(0)
    expect(run("always")).toBe(3)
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
