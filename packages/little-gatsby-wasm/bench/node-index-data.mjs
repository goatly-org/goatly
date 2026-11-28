// Synthetic node streams of the API benchmark's shapes for the lg-node-index parity check and
// microbenchmark. Posts are the API's small-profile entries (bench/lib.mjs apiPosts) turned into
// nodes like examples/benchmark-api/gatsby-node.mjs does; Author/Category nodes follow the large
// profile's shapes. 5% of the posts get a child node (parent = the post, another owner), a few
// nodes have an unknown parent, and a few have non-UUID ids (like Gatsby's "Site" node).
import { apiPosts, lg } from "./lib.mjs"

const { createNodeId } = await import(lg("node/utils/create-node-id.js"))
const { createContentDigest } = await import(lg("node/utils/content-digest.js"))

export const OWNER = "benchmark-api"
export const CHILD_OWNER = "transformer-post-meta"

/** a small deterministic PRNG */
export function rng(seed = 1) {
  let s = seed >>> 0 || 1
  return () => {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    return (s >>> 0) / 2 ** 32
  }
}

const node = (type, id, fields, owner = OWNER, parent = null) => ({
  ...fields,
  id,
  parent,
  children: [],
  internal: { type, contentDigest: createContentDigest(fields), owner },
})

/**
 * Collects the nodes of `posts` API posts (plus children, authors, categories, a few odd ones).
 * Built up front: both sides of a comparison get the very same objects.
 */
export async function apiNodes(posts, options) {
  const nodes = []
  for await (const node of apiNodeStream(posts, options)) nodes.push(node)
  return nodes
}

/** the same nodes, generated on the fly (nothing keeps them: memory measurements) */
export async function* apiNodeStream(posts, { seed = 7 } = {}) {
  const random = rng(seed)
  const authors = Math.max(1, Math.round(posts / 100))
  for (let i = 1; i <= authors; i++)
    yield node("Author", createNodeId(`Author-${i}`), {
      authorId: i,
      slug: `author-${i}`,
      name: `Author ${i}`,
      bio: `Writes about topic ${i % 17}.`,
      avatar: { url: `/avatars/${i}.png`, alt: `Author ${i}`, width: 96, height: 96 },
      updatedAt: "2026-11-27T00:00:00.000Z",
    })
  for (let i = 1; i <= 20; i++)
    yield node("Category", createNodeId(`Category-${i}`), {
      categoryId: i,
      slug: `category-${i}`,
      name: `Category ${i}`,
      description: `Posts of category ${i}.`,
      updatedAt: "2026-11-27T00:00:00.000Z",
    })
  for await (const entry of apiPosts(posts)) {
    const { id, ...fields } = entry
    const postId = createNodeId(`Post-${id}`)
    const post = {
      ...fields,
      postId: id,
      id: postId,
      parent: null,
      children: [],
      internal: { type: "Post", contentDigest: createContentDigest(entry), owner: OWNER },
    }
    // (the child is decided first: the post is complete when it is yielded)
    const childId = random() < 0.05 ? createNodeId(`PostMeta-${id}`) : undefined
    if (childId) post.children = [childId]
    yield post
    if (childId) {
      yield node(
        "PostMeta",
        childId,
        { words: fields.body.length >> 3, slug: fields.slug },
        CHILD_OWNER,
        postId,
      )
    }
    // (an unknown parent: e.g. a node whose parent was never created)
    if (random() < 0.002)
      yield node(
        "PostMeta",
        createNodeId(`Orphan-${id}`),
        { orphan: true },
        CHILD_OWNER,
        createNodeId(`Gone-${id}`),
      )
  }
  yield node("Site", "Site", { siteMetadata: { title: "API benchmark" } }, "internal-data-bridge")
  yield node("BenchmarkApiSync", createNodeId("BenchmarkApiSync"), {
    syncedAt: "2026-11-27T00:00:00.000Z",
  })
}
