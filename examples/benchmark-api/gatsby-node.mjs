import path from "node:path"

// The posts (and with the large profile the authors and categories they reference) come from the
// benchmark API (api-server.mjs). API_SYNC selects how they are sourced:
// - "full" (default): every build fetches every entry, like the sourceNodes of Gatsby's "sourcing
//   from an API" docs. Nodes whose content didn't change are only touched.
// - "delta": only the first build fetches every entry. Later builds fetch the entries changed since
//   the last sync and the lists of ids (to delete removed entries), like the delta syncs of CMS
//   source plugins. The nodes of the other entries are kept with enableStatefulSourceNodes.
// References (author, categories, related posts) are node ids with @link, like CMS source plugins
// create them.
// The checkpoint of the last sync is a node (BenchmarkApiSync), not a cache entry: nodes and plugin
// caches are persisted separately, and the checkpoint must describe the nodes a build starts from.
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

/**
 * fetches every page of /<collection>, `concurrency` at a time, and passes each page's entries to
 * onEntries
 */
async function fetchEntries(collection, query, onEntries) {
  const page = (n) =>
    getJson(`/${collection}?${query ? `${query}&` : ""}page=${n}&per_page=${perPage}`)
  const first = await page(1)
  onEntries(first.data)
  let next = 2
  const worker = async () => {
    while (next <= first.totalPages) onEntries((await page(next++)).data)
  }
  await Promise.all(
    Array.from({ length: Math.max(0, Math.min(concurrency, first.totalPages - 1)) }, worker),
  )
  return first
}

export const createSchemaCustomization = ({ actions }) => {
  // (the fields after body only have values with the large profile: see generate.mjs)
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
      author: Author @link
      categories: [Category!] @link
      related: [Post!] @link
      images: [PostImage!]
      seo: PostSeo
    }
    type PostImage {
      url: String!
      alt: String!
      width: Int!
      height: Int!
    }
    type PostSeo {
      title: String!
      description: String!
      canonical: String!
      noindex: Boolean!
    }
    type Author implements Node @dontInfer {
      authorId: Int!
      slug: String!
      name: String!
      bio: String!
      avatar: PostImage!
      updatedAt: Date! @dateformat
    }
    type Category implements Node @dontInfer {
      categoryId: Int!
      slug: String!
      name: String!
      description: String!
      updatedAt: Date! @dateformat
    }
    type BenchmarkApiSync implements Node @dontInfer {
      syncedAt: String!
    }
  `)
}

// the node type of each collection of the API, and how its entries become node fields
const nodeTypes = {
  posts: {
    type: "Post",
    fields: ({ id, authorId, categoryIds, relatedIds, ...fields }, nodeId) => ({
      ...fields,
      postId: id,
      author: authorId == null ? undefined : nodeId("authors", authorId),
      categories: categoryIds?.map((categoryId) => nodeId("categories", categoryId)),
      related: relatedIds?.map((relatedId) => nodeId("posts", relatedId)),
    }),
  },
  authors: { type: "Author", fields: ({ id, ...fields }) => ({ ...fields, authorId: id }) },
  categories: { type: "Category", fields: ({ id, ...fields }) => ({ ...fields, categoryId: id }) },
}

export const sourceNodes = async ({
  actions,
  createNodeId,
  createContentDigest,
  getNode,
  reporter,
}) => {
  const { createNode, deleteNode, enableStatefulSourceNodes } = actions
  const nodeId = (collection, id) => createNodeId(`${nodeTypes[collection].type}-${id}`)
  const { collections } = await getJson("/")
  const names = Object.keys(collections).filter((name) => nodeTypes[name])
  const fetched = Object.fromEntries(names.map((name) => [name, []]))
  const createNodes = (name) => (entries) => {
    const { type, fields } = nodeTypes[name]
    for (const entry of entries) {
      createNode({
        ...fields(entry, nodeId),
        id: nodeId(name, entry.id),
        parent: null,
        children: [],
        internal: { type, contentDigest: createContentDigest(entry) },
      })
      fetched[name].push(entry.id)
    }
  }
  // the API, and per collection the time of the last sync and the ids of the entries with nodes
  const checkpointId = createNodeId("BenchmarkApiSync")
  const saveCheckpoint = (synced) => {
    const checkpoint = { apiUrl, collections: synced }
    createNode({
      ...checkpoint,
      syncedAt: Object.values(synced)[0].syncedAt,
      id: checkpointId,
      parent: null,
      children: [],
      internal: { type: "BenchmarkApiSync", contentDigest: createContentDigest(checkpoint) },
    })
  }
  const start = performance.now()
  const summary = (what) =>
    names.map((name) => `${fetched[name].length}${what ? ` ${what}` : ""} ${name}`).join(", ")
  const done = (what) =>
    reporter.info(
      `${what} from ${apiUrl} (${sync} sync) in ${((performance.now() - start) / 1000).toFixed(2)}s`,
    )

  const checkpoint = getNode(checkpointId)
  const sameCollections =
    checkpoint?.collections &&
    names.length === Object.keys(checkpoint.collections).length &&
    names.every((name) => checkpoint.collections[name])
  if (sync === "full" || checkpoint?.apiUrl !== apiUrl || !sameCollections) {
    // every entry, without enableStatefulSourceNodes: the nodes of entries that are gone (or that
    // came from another API) are deleted as stale nodes
    const synced = {}
    await Promise.all(
      names.map(async (name) => {
        const first = await fetchEntries(name, "", createNodes(name))
        synced[name] = { syncedAt: first.syncedAt, ids: fetched[name] }
      }),
    )
    saveCheckpoint(Object.fromEntries(names.map((name) => [name, synced[name]])))
    return done(`Fetched ${summary()}`)
  }

  enableStatefulSourceNodes()
  let deleted = 0
  const synced = {}
  await Promise.all(
    names.map(async (name) => {
      const previous = checkpoint.collections[name]
      const first = await fetchEntries(
        name,
        `updated_since=${encodeURIComponent(previous.syncedAt)}`,
        createNodes(name),
      )
      const { ids } = await getJson(`/${name}/ids`)
      const current = new Set(ids)
      for (const id of previous.ids) {
        if (current.has(id)) continue
        const node = getNode(nodeId(name, id))
        if (node) {
          deleteNode(node)
          deleted++
        }
      }
      // (with the entries fetched now: one deleted after the request for the ids is deleted next time)
      for (const id of fetched[name]) current.add(id)
      synced[name] = { syncedAt: first.syncedAt, ids: [...current] }
    }),
  )
  saveCheckpoint(Object.fromEntries(names.map((name) => [name, synced[name]])))
  done(`Fetched ${summary("changed")}, deleted ${deleted}`)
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
      allAuthor {
        nodes {
          id
          slug
        }
      }
      allCategory {
        nodes {
          id
          slug
        }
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
  // (large profile)
  const authorTemplate = path.resolve("src/templates/author.js")
  for (const author of data.allAuthor.nodes)
    actions.createPage({
      path: `/authors/${author.slug}/`,
      component: authorTemplate,
      context: { id: author.id },
    })
  const categoryTemplate = path.resolve("src/templates/category.js")
  for (const category of data.allCategory.nodes)
    actions.createPage({
      path: `/categories/${category.slug}/`,
      component: categoryTemplate,
      context: { id: category.id },
    })
}
