// Query worker of test/datastore-values.test.ts: opens a store in a worker thread (read-only, like
// the build's query workers) and compares every node it reads with the codec's values.
import { isDeepStrictEqual } from "node:util"
import { pathToFileURL } from "node:url"
import { parentPort, workerData } from "node:worker_threads"
import { shapeNodes, valueNode } from "./nodes.mjs"

const { store, location, packages, shapes, withValueNode = true } = workerData
const modules = {
  memory: [
    "little-gatsby/dist/node/datastore/memory.js",
    "MemoryDataStore",
    { cacheDir: location },
  ],
  logfile: [
    "little-gatsby/dist/node/datastore/logfile/index.js",
    "LogFileDataStore",
    { dir: location },
  ],
  sqlite: ["little-gatsby-datastore-sqlite/dist/index.js", "SqliteDataStore", { file: location }],
  lmdb: ["little-gatsby-datastore-lmdb/dist/index.js", "LmdbDataStore", { file: location }],
}
const load = async (file) => import(pathToFileURL(`${packages}/${file}`).href)
const [file, name, options] = modules[store]
const Store = (await load(file))[name]
const { createMemoryNodeCodec } = await load("little-gatsby/dist/node/datastore/codec.js")
const codec = createMemoryNodeCodec()

const ds = new Store(options)
const loaded = await ds.load()
const mismatches = []
for (const node of [...(withValueNode ? [valueNode("n1")] : []), ...shapeNodes(shapes)]) {
  let got
  try {
    got = ds.getNode(node.id)
  } catch (e) {
    got = e
  }
  if (!isDeepStrictEqual(got, codec.unpack(codec.pack(node)))) mismatches.push(node.id)
}
await ds.close?.()
parentPort.postMessage({ loaded, mismatches })
