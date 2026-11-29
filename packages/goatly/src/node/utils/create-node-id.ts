import crypto from "node:crypto"

/** Same seed constant as Gatsby so that generated node ids are identical. */
const SEED_CONSTANT = "638f7a53-c567-4eca-8fc1-b23efb1cfb2b"

const HEX = "0123456789abcdef"

// the one-shot hash (Node >= 21.7, Bun) needs no Hash object, and the "binary" digest (one
// latin1 char per byte) no Buffer
const sha1Binary: (data: Uint8Array) => string =
  typeof crypto.hash === "function"
    ? (data) => crypto.hash("sha1", data, "binary")
    : (data) => crypto.createHash("sha1").update(data).digest("binary")

// reused by every call (v5 is synchronous): the hash input and the 36 chars of the uuid
const hashInput = Buffer.allocUnsafe(4096)
const uuidChars = Buffer.alloc(36, "-")

function uuidToBytes(uuid: string): Buffer {
  return Buffer.from(uuid.replace(/-/g, ""), "hex")
}

/** UUID v5 of `name` in the namespace given as its 16 bytes */
function v5(name: string, namespace: Uint8Array): string {
  // (UTF-8 needs at most 3 bytes per UTF-16 code unit; names that may not fit get their own buffer)
  const size = 16 + name.length * 3
  const buf = size <= hashInput.length ? hashInput : Buffer.allocUnsafe(size)
  buf.set(namespace)
  const digest = sha1Binary(buf.subarray(0, 16 + buf.write(name, 16)))
  for (let i = 0, j = 0; i < 16; i++) {
    let byte = digest.charCodeAt(i)
    if (i === 6) byte = (byte & 0x0f) | 0x50 // version 5
    else if (i === 8) byte = (byte & 0x3f) | 0x80 // RFC 4122 variant
    if (j === 8 || j === 13 || j === 18 || j === 23) j++ // keep the dash
    uuidChars[j++] = HEX.charCodeAt(byte >> 4)
    uuidChars[j++] = HEX.charCodeAt(byte & 15)
  }
  return uuidChars.toString("latin1")
}

/** RFC 4122 UUID v5 (SHA-1, namespaced) – identical output to the `uuid` package's v5(). */
export function uuidv5(name: string, namespace: string): string {
  const ns = uuidToBytes(namespace)
  // (like the uuid package; v5 hashes exactly 16 namespace bytes)
  if (ns.length !== 16) throw new TypeError("Invalid UUID")
  return v5(name, ns)
}

const SEED_BYTES = uuidToBytes(SEED_CONSTANT)
const namespaceBytes = new Map<string, Uint8Array>()

/**
 * Generate a stable, unique node id. Matches `gatsby/dist/utils/create-node-id`.
 */
export function createNodeId(id: string | number, namespace = ""): string {
  let input = id
  if (typeof input === "number") input = input.toString()
  else if (typeof input !== "string") {
    throw new Error(`createNodeId() expects a string or number, received ${typeof input}`)
  }
  let ns = namespaceBytes.get(namespace)
  if (ns === undefined) {
    // (the empty namespace too: Gatsby hashes it like any other)
    ns = uuidToBytes(v5(namespace, SEED_BYTES))
    namespaceBytes.set(namespace, ns)
  }
  // (Gatsby's id cache of the empty namespace is its cache of namespace UUIDs: id "" gets the
  // UUID of namespace "")
  if (input === "" && namespace === "") return v5("", SEED_BYTES)
  return v5(input, ns)
}
