#!/usr/bin/env node
// Micro-benchmark of the node datastores with this site's real nodes.
//
//   node generate.mjs 2000 && DATASTORE=memory gatsby build   # once: the memory store's snapshot (the node samples)
//   node datastores.mjs [--posts 100000] [memory logfile lmdb sqlite]
//
// Builds `posts` × (File, MarkdownRemark, SitePage) nodes from the samples in .cache/data/nodes.msgpack
// and measures, each phase in a fresh process:
//   - write:   setNode for every node + persist (cold sourcing)
//   - read:    load (warm build start), 100k random getNode, 100k getNodesByIds, a scan of all
//              MarkdownRemark nodes, hot reads
//   - workers: three worker threads load the store and read 30k random nodes each (query workers)
// Run it with Bun the same way (`bun datastores.mjs`).
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads"

const isBun = typeof Bun !== "undefined"
const here = import.meta.dirname
const gc = () => (isBun ? Bun.gc(true) : globalThis.gc?.())
const mb = (n) => Math.round(n / 1048576)

// the built-in stores' own modules: importing `gatsby/node` would load all of little-gatsby's Node
// core and count it towards the stores' heap and worker start
const core = (file) =>
  import(
    pathToFileURL(path.join(here, "../../packages/little-gatsby/dist/node/datastore", file)).href
  )

async function createStore(name, cacheDir) {
  switch (name) {
    case "memory":
      return new (await core("memory.js")).MemoryDataStore({ cacheDir })
    case "logfile":
      return new (await core("logfile/index.js")).LogFileDataStore({ cacheDir })
    case "sqlite":
      return new (await import("little-gatsby-datastore-sqlite")).SqliteDataStore({ cacheDir })
    case "lmdb":
      return new (await import("little-gatsby-datastore-lmdb")).LmdbDataStore({ cacheDir })
  }
  throw new Error(`unknown datastore ${name}`)
}

/** the nodes of a memory store snapshot (`MAGIC` + version, chunks of encoded node arrays) */
async function readSamples() {
  const file = path.join(here, ".cache", "data", "nodes.msgpack")
  const buf = fs.readFileSync(file)
  const codec = (await core("codec.js")).createSelfContainedNodeCodec()
  const nodes = []
  for (let pos = 11; pos < buf.length;) {
    const length = buf.readUInt32LE(pos)
    nodes.push(...codec.unpack(buf.subarray(pos + 4, pos + 4 + length)))
    pos += 4 + length
  }
  return nodes
}

const uid = (i, kind) => `${kind}${String(i).padStart(7, "0")}-5c2e-5a1b-9f3d-6b7e8a9c0d1e`
function* generate(samples, posts) {
  const of = (type) => samples.filter((n) => n.internal.type === type)
  const [files, mds, pages] = [of("File"), of("MarkdownRemark"), of("SitePage")]
  for (const n of samples)
    if (!["File", "MarkdownRemark", "SitePage"].includes(n.internal.type)) yield n
  let counter = 10
  for (let i = 0; i < posts; i++) {
    const file = structuredClone(files[i % files.length])
    const md = structuredClone(mds[i % mds.length])
    Object.assign(file, { id: uid(i, "f"), children: [uid(i, "m")], relativePath: `post-${i}.md` })
    Object.assign(md, { id: uid(i, "m"), parent: file.id })
    file.internal.contentDigest = `${i}`.padStart(32, "d")
    md.internal.contentDigest = `${i}`.padStart(32, "e")
    file.internal.counter = counter++
    md.internal.counter = counter++
    yield file
    yield md
  }
  for (let i = 0; i < posts; i++) {
    const page = structuredClone(pages[i % pages.length])
    Object.assign(page, { id: `SitePage /posts/post-${i}/`, path: `/posts/post-${i}/` })
    page.pageContext = { id: uid(i, "m") }
    page.internal.counter = counter++
    yield page
  }
}

/** ids of random File, MarkdownRemark and SitePage nodes */
function randomIds(posts, count, seed) {
  const ids = []
  for (let i = 0; i < count; i++) {
    seed = (seed * 1664525 + 1013904223) % 4294967296
    const post = seed % posts
    ids.push([uid(post, "m"), uid(post, "f"), `SitePage /posts/post-${post}/`][i % 3])
  }
  return ids
}

async function time(fn) {
  const start = performance.now()
  const result = await fn()
  return [Math.round(performance.now() - start), result]
}
function memory() {
  gc()
  const m = process.memoryUsage()
  return { heap: mb(m.heapUsed), rss: mb(m.rss) }
}

async function phase(store, name, posts, cacheDir) {
  if (name === "write") {
    fs.rmSync(cacheDir, { recursive: true, force: true })
    const ds = await createStore(store, cacheDir)
    await ds.load?.()
    const nodes = [...generate(await readSamples(), posts)]
    const [write] = await time(() => {
      for (const node of nodes) {
        ds.getNodeDigest?.(node.id)
        ds.setNode(node)
      }
    })
    const [persist] = await time(async () => {
      await ds.ready()
      await ds.persist?.()
    })
    await ds.close?.()
    return { nodes: nodes.length, write, persist }
  }
  if (name === "read") {
    const before = memory()
    const ds = await createStore(store, cacheDir)
    const [load] = await time(() => ds.load())
    const loaded = memory()
    const ids = randomIds(posts, 100_000, 1)
    const [get] = await time(() => {
      for (const id of ids) if (!ds.getNode(id)) throw new Error(`missing ${id}`)
    })
    const batches = randomIds(posts, 100_000, 7)
    const [batch] = await time(() => {
      for (let i = 0; i < batches.length; i += 1000) {
        const chunk = batches.slice(i, i + 1000)
        if (ds.getNodesByIds) ds.getNodesByIds(chunk)
        else chunk.map((id) => ds.getNode(id))
      }
    })
    const [scan] = await time(() => {
      let n = 0
      for (const node of ds.iterateNodesByType("MarkdownRemark")) n += node.frontmatter.title.length
      return n
    })
    const [hot] = await time(() => {
      for (let r = 0; r < 20; r++) for (const id of ids.slice(0, 5000)) ds.getNode(id)
    })
    await ds.close?.()
    return { load, loadHeapMb: loaded.heap - before.heap, get, batch, scan, hot }
  }
  if (name === "workers") {
    const ds = await createStore(store, cacheDir)
    await ds.load()
    // the build persists right before it starts query workers
    await ds.persist?.()
    const before = memory()
    const workers = [0, 1, 2].map(
      (i) =>
        new Worker(new URL(import.meta.url), {
          workerData: { store, cacheDir, posts, seed: 11 + i },
        }),
    )
    // all three workers hold their stores until every one has reported (no teardown in `ready`)
    const [ready, results] = await time(() =>
      Promise.all(
        workers.map(
          (worker) =>
            new Promise((resolve, reject) => {
              worker.once("message", resolve)
              worker.once("error", reject)
            }),
        ),
      ),
    )
    // the whole process (main thread and the three workers) at that point
    const rssMb = mb(process.memoryUsage().rss) - before.rss
    await Promise.all(
      workers.map((worker) => {
        const exited = new Promise((resolve) => worker.once("exit", resolve))
        worker.postMessage("exit")
        return exited
      }),
    )
    await ds.close?.()
    return {
      ready,
      workerLoad: Math.max(...results.map((r) => r.load)),
      workerHeapMb: Math.max(...results.map((r) => r.heap)),
      rssMb,
    }
  }
  throw new Error(`unknown phase ${name}`)
}

if (!isMainThread) {
  const { store, cacheDir, posts, seed } = workerData
  const ds = await createStore(store, cacheDir)
  const [load, ok] = await time(() => ds.load())
  if (!ok) throw new Error("the worker could not load the store")
  for (const id of randomIds(posts, 30_000, seed))
    if (!ds.getNode(id)) throw new Error(`missing ${id}`)
  const { heap } = memory()
  parentPort.postMessage({ load, heap })
  parentPort.once("message", async () => {
    await ds.close?.()
    process.exit(0)
  })
} else if (process.argv[2] === "--phase") {
  const [, , , store, name, posts, cacheDir] = process.argv
  console.log(JSON.stringify(await phase(store, name, Number(posts), cacheDir)))
} else {
  const args = process.argv.slice(2)
  const postsAt = args.indexOf("--posts")
  const posts = postsAt === -1 ? 100_000 : Number(args.splice(postsAt, 2)[1])
  const stores = args.length ? args : ["memory", "logfile", "lmdb", "sqlite"]
  const runtime = isBun ? ["bun"] : [process.execPath, "--expose-gc", "--max-old-space-size=8000"]
  const results = {}
  for (const store of stores) {
    const cacheDir = path.join(here, ".cache", "datastore-bench", store)
    results[store] = {}
    for (const name of ["write", "read", "workers"]) {
      const run = spawnSync(
        runtime[0],
        [...runtime.slice(1), import.meta.filename, "--phase", store, name, posts, cacheDir],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "inherit"],
          env: { ...process.env, NODE_NO_WARNINGS: "1" },
        },
      )
      if (run.status !== 0) throw new Error(`${store} ${name} failed`)
      Object.assign(results[store], JSON.parse(run.stdout.trim().split("\n").pop()))
    }
    fs.rmSync(cacheDir, { recursive: true, force: true })
  }
  const rows = [
    ["nodes", (r) => r.nodes],
    ["write all nodes (ms)", (r) => r.write],
    ["persist (ms)", (r) => r.persist],
    ["load (ms)", (r) => r.load],
    ["heap after load (MB)", (r) => r.loadHeapMb],
    ["100k random getNode (ms)", (r) => r.get],
    ["100k getNodesByIds (ms)", (r) => r.batch],
    ["scan MarkdownRemark (ms)", (r) => r.scan],
    ["100k hot getNode (ms)", (r) => r.hot],
    ["3 workers ready (ms)", (r) => r.ready],
    ["worker load (ms)", (r) => r.workerLoad],
    ["worker heap (MB)", (r) => r.workerHeapMb],
    ["RSS + 3 workers (MB)", (r) => r.rssMb],
  ]
  console.log(
    `\n${posts} posts, ${isBun ? `Bun ${Bun.version}` : `Node.js ${process.versions.node}`}\n`,
  )
  console.log(`| ${["", ...stores].join(" | ")} |\n|${" --- |".repeat(stores.length + 1)}`)
  for (const [label, get] of rows)
    console.log(`| ${[label, ...stores.map((s) => get(results[s]) ?? "")].join(" | ")} |`)
}
