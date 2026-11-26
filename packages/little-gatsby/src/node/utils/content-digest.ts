import { createHash } from "node:crypto"
import objectHash from "node-object-hash"

// Same hasher configuration as `gatsby-core-utils` so digests are byte-for-byte compatible.
const hasher = objectHash({
  coerce: false,
  alg: "md5",
  enc: "hex",
  sort: { map: true, object: true, array: false, set: false },
})

export function createContentDigest(input: unknown): string {
  // (null too: node-object-hash hashes it as "<:null>", like gatsby-core-utils)
  if (typeof input === "object" && !Buffer.isBuffer(input)) {
    return hasher.hash(input as object)
  }
  return createHash("md5")
    .update(input as string | Buffer)
    .digest("hex")
}

/**
 * Gatsby overrides createContentDigest inside node APIs to strip auto-generated
 * fields from nodes, so that digests stay stable.
 */
export function createNodeContentDigest(node: any): string {
  if (!node?.internal?.type) return createContentDigest(node)
  return createContentDigest({
    ...node,
    internal: {
      ...node.internal,
      contentDigest: undefined,
      owner: undefined,
      fieldOwners: undefined,
      ignoreType: undefined,
      counter: undefined,
    },
    fields: undefined,
  })
}

/** Fast non-cryptographic hash for cache keys (not user-facing). */
export function quickHash(input: string | Buffer): string {
  return createHash("sha1").update(input).digest("base64url").slice(0, 20)
}
