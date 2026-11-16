import path from "node:path"

// The posts come from the benchmark API (api-server.mjs). API_SYNC selects how they are sourced:
// - "full" (default): every build fetches every post, like the sourceNodes of Gatsby's "sourcing from
//   an API" docs. Nodes whose content didn't change are only touched.
// - "delta": only the first build fetches every post. Later builds fetch the posts changed since the
//   last sync and the list of ids (to delete removed posts), like the delta syncs of CMS source
//   plugins. The nodes of the other posts are kept with enableStatefulSourceNodes.
const apiUrl = (process.env.API_URL ?? "http://127.0.0.1:4100").replace(/\/+$/, "")
const sync = process.env.API_SYNC === "delta" ? "delta" : "full"
const perPage = 100
const concurrency = Number(process.env.API_CONCURRENCY ?? 8)

async function getJson(pathname) {
  const url = apiUrl + pathname
  let res
  try {
    res = await fetch(url)
  } catch (error) {
    throw new Error(
      `Could not reach the benchmark API at ${apiUrl} (start it with "node api-server.mjs"): ${error.cause?.message ?? error.message}`,
      { cause: error },
    )
  }
  if (!res.ok) throw new Error(`GET ${url}: HTTP ${res.status} ${await res.text()}`)
  return res.json()
}

/** fetches every page of /posts, `concurrency` at a time, and passes each page's posts to onPosts */
async function fetchPosts(query, onPosts) {
  const page = (n) => getJson(`/posts?${query ? `${query}&` : ""}page=${n}&per_page=${perPage}`)
  const first = await page(1)
  onPosts(first.data)
  let next = 2
  const worker = async () => {
    while (next <= first.totalPages) onPosts((await page(next++)).data)
  }
  await Promise.all(
    Array.from({ length: Math.max(0, Math.min(concurrency, first.totalPages - 1)) }, worker),
  )
  return first
}

export const createSchemaCustomization = ({ actions }) => {
  actions.createTypes(`
    type Post implements Node @dontInfer {
      postId: Int!
      slug: String!
      title: String!
      date: Date! @dateformat
      updatedAt: Date! @dateformat
      description: String!
      tags: [String!]!
      excerpt: String!
      readingTime: Int!
      body: String!
    }
  `)
}

export const sourceNodes = async ({
  actions,
  cache,
  createNodeId,
  createContentDigest,
  getNode,
  reporter,
}) => {
  const { createNode, deleteNode, enableStatefulSourceNodes } = actions
  const nodeId = (postId) => createNodeId(`Post-${postId}`)
  const fetched = []
  const createPostNodes = (posts) => {
    for (const post of posts) {
      const { id, ...fields } = post
      createNode({
        ...fields,
        id: nodeId(id),
        postId: id,
        parent: null,
        children: [],
        internal: { type: "Post", contentDigest: createContentDigest(post) },
      })
      fetched.push(id)
    }
  }
  const start = performance.now()
  const done = (what) =>
    reporter.info(
      `${what} from ${apiUrl} (${sync} sync) in ${((performance.now() - start) / 1000).toFixed(2)}s`,
    )

  if (sync === "full") {
    await fetchPosts("", createPostNodes)
    return done(`Fetched ${fetched.length} posts`)
  }

  enableStatefulSourceNodes()
  // { syncedAt, ids }: the time of the last sync and the ids of the posts that have nodes
  const state = await cache.get("sync")
  // (without the nodes of the last sync, e.g. after deleting .cache/data, everything is fetched again)
  if (!state || (state.ids.length && !getNode(nodeId(state.ids[0])))) {
    const first = await fetchPosts("", createPostNodes)
    await cache.set("sync", { syncedAt: first.syncedAt, ids: fetched })
    return done(`Fetched ${fetched.length} posts`)
  }
  const first = await fetchPosts(
    `updated_since=${encodeURIComponent(state.syncedAt)}`,
    createPostNodes,
  )
  const { ids } = await getJson("/posts/ids")
  const current = new Set(ids)
  let deleted = 0
  for (const id of state.ids) {
    if (current.has(id)) continue
    const node = getNode(nodeId(id))
    if (node) {
      deleteNode(node)
      deleted++
    }
  }
  // (with the posts fetched now: one deleted after the request for the ids is deleted next time)
  for (const id of fetched) current.add(id)
  await cache.set("sync", { syncedAt: first.syncedAt, ids: [...current] })
  done(`Fetched ${fetched.length} changed posts, deleted ${deleted}`)
}

export const createPages = async ({ graphql, actions }) => {
  const { data, errors } = await graphql(`
    {
      allPost(sort: { date: DESC }) {
        nodes {
          id
          slug
        }
      }
      tags: allPost {
        distinct(field: { tags: SELECT })
      }
    }
  `)
  if (errors) throw new Error(errors.map((e) => e.message).join("\n"))
  const posts = data.allPost.nodes
  const postTemplate = path.resolve("src/templates/post.js")
  const listTemplate = path.resolve("src/templates/list.js")
  const tagTemplate = path.resolve("src/templates/tag.js")
  posts.forEach((post) =>
    actions.createPage({
      path: `/posts/${post.slug}/`,
      component: postTemplate,
      context: { id: post.id },
    }),
  )
  const perPage = 20
  const numPages = Math.ceil(posts.length / perPage)
  for (let i = 0; i < numPages; i++) {
    actions.createPage({
      path: i === 0 ? "/" : `/page/${i + 1}/`,
      component: listTemplate,
      context: { limit: perPage, skip: i * perPage, numPages, currentPage: i + 1 },
    })
  }
  for (const tag of data.tags.distinct) {
    actions.createPage({ path: `/tags/${tag}/`, component: tagTemplate, context: { tag } })
  }
}
