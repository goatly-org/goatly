import { createHash } from "node:crypto"

/** Same seed constant as Gatsby so that generated node ids are identical. */
const SEED_CONSTANT = "638f7a53-c567-4eca-8fc1-b23efb1cfb2b"

function uuidToBytes(uuid: string): Buffer {
  return Buffer.from(uuid.replace(/-/g, ""), "hex")
}

function bytesToUuid(buf: Buffer): string {
  const hex = buf.toString("hex")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/** RFC 4122 UUID v5 (SHA-1, namespaced) – identical output to the `uuid` package's v5(). */
export function uuidv5(name: string, namespace: string): string {
  const hash = createHash("sha1")
  hash.update(uuidToBytes(namespace))
  hash.update(name, "utf8")
  const bytes = hash.digest().subarray(0, 16)
  bytes[6] = (bytes[6]! & 0x0f) | 0x50
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  return bytesToUuid(bytes)
}

const namespaceCache = new Map<string, Map<string, string>>()

/**
 * Generate a stable, unique node id. Matches `gatsby/dist/utils/create-node-id`.
 */
export function createNodeId(id: string | number, namespace = ""): string {
  let input = id
  if (typeof input === "number") input = input.toString()
  else if (typeof input !== "string") {
    throw new Error(`createNodeId() expects a string or number, received ${typeof input}`)
  }
  let cache = namespaceCache.get(namespace)
  if (!cache) {
    cache = new Map()
    namespaceCache.set(namespace, cache)
  }
  let result = cache.get(input)
  if (result === undefined) {
    const ns = namespace === "" ? SEED_CONSTANT : uuidv5(namespace, SEED_CONSTANT)
    result = uuidv5(input, ns)
    cache.set(input, result)
  }
  return result
}
