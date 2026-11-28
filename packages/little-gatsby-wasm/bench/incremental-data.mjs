// Shared data of bench/incremental.mjs and bench/incremental-parity.mjs: an API-benchmark-shaped
// site (examples/benchmark-api, small profile) as the incremental state sees it, the previous
// build's state in today's format (written with the real build/incremental.ts + build/state.ts
// functions from packages/little-gatsby/dist), the matching public/ files (empty), and the same
// previous build through the WASM state.
import fs from "node:fs"
import path from "node:path"
import { postsFor, apiPosts, lg } from "./lib.mjs"
import { WasmBuildState, RecordEncoder, SENTINEL } from "../src/incremental.mjs"

export const inc = await import(lg("node/build/incremental.js"))
export const { openBuildState } = await import(lg("node/build/state.js"))
export const { QueryDependencies, ALL_TYPES } = await import(lg("node/query/dependencies.js"))
export const paths = await import(lg("node/utils/paths.js"))
const { createNodeId } = await import(lg("node/utils/create-node-id.js"))
const { createContentDigest } = await import(lg("node/utils/content-digest.js"))

const root = "/site"
export const TEMPLATES = {
  post: `${root}/src/templates/post.js`,
  list: `${root}/src/templates/list.js`,
  tag: `${root}/src/templates/tag.js`,
  notFound: `${root}/src/pages/404.js`,
}
// (the template queries of examples/benchmark-api, shortened: only their text matters here)
export const componentQueries = {
  [TEMPLATES.post]:
    'query PostTemplate($id: String!) { post(id: { eq: $id }) { title date(formatString: "MMMM D, YYYY") readingTime tags body author { name slug } categories { name slug } related { slug title } images { url alt width height } } }',
  [TEMPLATES.list]:
    'query ListTemplate($skip: Int!, $limit: Int!) { allPost(sort: { date: DESC }, limit: $limit, skip: $skip) { nodes { id slug title date(formatString: "MMMM D, YYYY") excerpt } } }',
  [TEMPLATES.tag]:
    "query TagTemplate($tag: String) { allPost(filter: { tags: { in: [$tag] } }, sort: { date: DESC }, limit: 50) { totalCount nodes { slug title } } }",
}
export const SCHEMA_HASH = "1a8990bb41de6196"
export const SSR_HASH = "8ee346af503142ec"

function page(pagePath, componentPath, context) {
  return {
    path: pagePath,
    component: componentPath,
    componentPath,
    componentChunkName: paths.generateComponentChunkName(componentPath, root),
    context,
    matchPath: undefined,
    internalComponentName: "ComponentX",
    pluginCreatorId: "",
    updatedAt: 0,
  }
}

/**
 * The site at `pageCount` pages: nodes (post nodes like gatsby-node.mjs creates them + the
 * internal ones), pages like its createPages, and per page its dependencies.
 */
export async function makeSite(pageCount) {
  const posts = postsFor(pageCount)
  const nodes = []
  const internal = (id, type, content) => ({
    id,
    parent: null,
    children: [],
    internal: { type, contentDigest: createContentDigest(content) },
  })
  for (let i = 0; i < 4; i++) nodes.push(internal(createNodeId(`plugin-${i}`), "SitePlugin", { i }))
  nodes.push(internal("SiteBuildMetadata", "SiteBuildMetadata", { t: 1 }))
  nodes.push(internal("Site", "Site", { siteMetadata: {} }))
  const postNodes = []
  for await (const entry of apiPosts(posts)) {
    const node = {
      id: createNodeId(`Post-${entry.id}`),
      parent: null,
      children: [],
      internal: { type: "Post", contentDigest: createContentDigest(entry) },
      slug: entry.slug,
    }
    nodes.push(node)
    postNodes.push(node)
  }
  nodes.push(internal(createNodeId("BenchmarkApiSync"), "BenchmarkApiSync", { posts }))
  const pages = []
  /** per page: [node ids, connections] */
  const deps = []
  postNodes.forEach((post, i) => {
    pages.push(page(`/posts/${post.slug}/`, TEMPLATES.post, { id: post.id }))
    // the post and (like the large profile's related posts) up to 3 more
    const n = [post.id]
    for (let k = 1; k <= i % 4; k++) n.push(postNodes[(i + k * 37) % postNodes.length].id)
    deps.push([n, []])
  })
  const numPages = Math.ceil(postNodes.length / 20)
  for (let i = 0; i < numPages; i++) {
    pages.push(
      page(i === 0 ? "/" : `/page/${i + 1}/`, TEMPLATES.list, {
        limit: 20,
        skip: i * 20,
        numPages,
        currentPage: i + 1,
      }),
    )
    deps.push([[], ["Post"]])
  }
  for (let t = 0; t < 20; t++) {
    pages.push(page(`/tags/tag-${t}/`, TEMPLATES.tag, { tag: `tag-${t}` }))
    deps.push([[], ["Post"]])
  }
  pages.push(page("/404/", TEMPLATES.notFound, {}))
  deps.push([[], []])
  pages.push(page("/404.html", TEMPLATES.notFound, {}))
  deps.push([[], []])
  const digests = new Map(nodes.map((n) => [n.id, inc.nodeDigest(n)]))
  return {
    pageCount,
    pages,
    deps,
    nodes,
    digests,
    types: new Map(nodes.map((n) => [n.id, n.internal.type])),
  }
}

/** the result hash of page i: changes when a node it depends on changes */
export function resultHash(site, i) {
  const [n] = site.deps[i]
  let s = site.pages[i].path
  for (const id of n) s += site.digests.get(id) ?? "-"
  return inc.hashString(s)
}

/** the QueryRecord a query worker sends for page i ([path, r, n, c], serializeDependencies) */
export function queryRecord(site, i) {
  const deps = new QueryDependencies()
  for (const id of site.deps[i][0]) deps.addNode(id)
  for (const c of site.deps[i][1]) deps.addConnection(c)
  const { n, c } = inc.serializeDependencies(deps, (id) => site.types.get(id))
  return [site.pages[i].path, resultHash(site, i), n, c]
}

/** the previous build's state in today's format (real createQueryState/pageQueryHash/htmlDigest) */
export function tsState(site) {
  const states = inc.computeNodeStates(site.nodes)
  const queries = inc.createQueryState(SCHEMA_HASH, states, site.nodes.length)
  queries.generation = "gen-0"
  const html = { ssrHash: SSR_HASH, pages: {} }
  site.pages.forEach((p, i) => {
    const [pagePath, r, n, c] = queryRecord(site, i)
    queries.pages[pagePath] = {
      q: inc.pageQueryHash(p, componentQueries[p.componentPath]),
      r,
      n,
      c,
    }
    html.pages[pagePath] = inc.htmlDigest(p, r)
  })
  return { queries, html }
}

export async function writeTsState(site, cacheDir, layout = "single") {
  const { queries, html } = tsState(site)
  fs.mkdirSync(path.join(cacheDir, "data"), { recursive: true })
  const bs = openBuildState(cacheDir, layout)
  bs.writeHtml(html)
  await bs.writeQueries(queries)
}

/** empty index.html + page-data.json files for every page (what the previous build wrote) */
export function makePublic(site, publicDir) {
  fs.rmSync(publicDir, { recursive: true, force: true })
  for (const p of site.pages) {
    for (const file of [
      paths.generateHtmlPath(publicDir, p.path),
      paths.generatePageDataPath(publicDir, p.path),
    ]) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, "")
    }
  }
  fs.mkdirSync(path.join(publicDir, "assets"), { recursive: true })
  fs.writeFileSync(path.join(publicDir, "chunk-map.json"), "{}")
}

/** the worker side: records of `ordinals` in batches of 50 (RecordEncoder, transferable) */
export function recordBatches(site, ordinals) {
  const out = []
  const enc = new RecordEncoder()
  for (let k = 0; k < ordinals.length; k++) {
    const i = ordinals[k]
    const [, r, n, c] = queryRecord(site, i)
    enc.add(i, r, n, c)
    if (enc.count === 50) out.push(enc.take())
  }
  if (enc.count) out.push(enc.take())
  return out
}

/** node changes of a cold build: every node created */
export function allNodeChanges(site) {
  const changes = new Map()
  for (const n of site.nodes) changes.set(n.id, [site.digests.get(n.id), n.internal.type])
  return changes
}

/** the previous (cold) build through the WASM state: its image in cacheDir, the sentinel */
export function wasmBuild0(site, cacheDir, publicDir, layout = "single") {
  const ws = new WasmBuildState()
  ws.begin(SCHEMA_HASH)
  ws.applyNodeChanges(allNodeChanges(site))
  ws.setPages(site.pages, componentQueries)
  const { dirty } = ws.classify(publicDir, { manifest: "trust" })
  for (const b of recordBatches(site, dirty)) ws.addRecords(b)
  ws.toRender(SSR_HASH)
  ws.save(cacheDir, { layout, generation: "gen-0", outputGeneration: "out-0" })
  if (publicDir) WasmBuildState.writeSentinel(publicDir, "out-0")
  return ws
}

export { SENTINEL }
