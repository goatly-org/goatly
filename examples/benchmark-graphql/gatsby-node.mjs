import path from "node:path"
import {
  buildClientSchema,
  getIntrospectionQuery,
  getNamedType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  isUnionType,
} from "graphql"

// Sources the nodes from the benchmark GraphQL API (remote/server.mjs) the way a source plugin
// built with gatsby-graphql-source-toolkit does:
//
// - it reads the API's schema (introspection), and takes every type the API lists
//   (`articles(limit, offset)`) for a node type;
// - per node type it pages through a generated LIST query that selects all fields; fields that
//   reference another node type select only that node's type and id, stored on the node as
//   { remoteTypeName, remoteId };
// - createSchemaCustomization builds the Gatsby types from the API's schema (`Cms_Article`, …), not
//   inferred, and references are resolved when a query reads them: `nodeModel.getNodeById` and
//   `getNodesByIds` in the fields' resolvers, not `@link`.
//
// Unlike the toolkit it doesn't page with cursors, alias fields with arguments or source changes
// only (sourceNodeChanges): every build fetches every entry.
//
// PROFILE=large (set it for the API, too: its entries are bigger then) adds the pages of a
// content-heavy site, whose queries read far more than a page's own entry:
//
// - every article page lists the newest articles that share one of its tags;
// - /search/ holds an index of every article and product, as sites with a local search build it;
// - /archive/<year>/<month>/ lists the articles of a month (a range of dates);
// - /feeds/<category>/ has the newest 100 articles of a category with their full text.
const large = process.env.PROFILE === "large"
const apiUrl = process.env.GRAPHQL_URL ?? "http://127.0.0.1:4200/graphql"
const prefix = "Cms_"
const perPage = 100
/** list queries running at a time (the toolkit's default concurrency: 10) */
const concurrency = Number(process.env.API_CONCURRENCY ?? 10)

async function execute(query, variables) {
  let res
  try {
    res = await fetch(apiUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
    })
  } catch (error) {
    throw new Error(
      `Could not reach the benchmark GraphQL API at ${apiUrl} (start it with "PAGES=<n> node remote/server.mjs"): ${error.cause?.message ?? error.message}`,
      { cause: error },
    )
  }
  const { data, errors } = await res.json()
  if (errors?.length) throw new Error(`${apiUrl}: ${errors.map((e) => e.message).join("\n")}`)
  return data
}

/** the API's schema, and its node types: remote type name → the Query field that lists it */
let remote
async function loadRemote() {
  if (remote) return remote
  const schema = buildClientSchema(await execute(getIntrospectionQuery()))
  const nodeTypes = new Map()
  for (const field of Object.values(schema.getQueryType().getFields())) {
    const type = getNamedType(field.type)
    const paged = ["limit", "offset"].every((name) => field.args.some((arg) => arg.name === name))
    if (paged && isObjectType(type) && type.getFields().id) nodeTypes.set(type.name, field.name)
  }
  return (remote = { schema, nodeTypes })
}

/**
 * The selection of a type's fields for a LIST query: scalars as they are, objects and union
 * members with their fields, and references to node types as { remoteTypeName, remoteId }
 */
function selectionOf(type, nodeTypes, top = false) {
  if (isUnionType(type))
    return `{ remoteTypeName: __typename ${type
      .getTypes()
      .map((member) => `... on ${member.name} ${selectionOf(member, nodeTypes)}`)
      .join(" ")} }`
  if (nodeTypes.has(type.name) && !top) return "{ remoteTypeName: __typename remoteId: id }"
  const fields = Object.values(type.getFields()).map((field) => {
    const named = getNamedType(field.type)
    if (top && field.name === "id") return "remoteId: id"
    return isScalarType(named) ? field.name : `${field.name} ${selectionOf(named, nodeTypes)}`
  })
  return `{ remoteTypeName: __typename ${fields.join(" ")} }`
}

const gatsbyNodeId = (createNodeId, { remoteTypeName, remoteId }) =>
  createNodeId(`${remoteTypeName}:${remoteId}`)

/** e.g. `[Article!]!` → `[Cms_Article!]!` */
function gatsbyTypeOf(type, fieldName) {
  if (isNonNullType(type)) return `${gatsbyTypeOf(type.ofType, fieldName)}!`
  if (isListType(type)) return `[${gatsbyTypeOf(type.ofType, fieldName)}]`
  if (!isScalarType(type)) return prefix + type.name
  // (the API's dates are ISO strings: formatted and sorted as dates here)
  if (type.name === "String" && fieldName.endsWith("At")) return "Date"
  return type.name === "ID" ? "String" : type.name
}

export const createSchemaCustomization = async ({ actions, schema, createNodeId }) => {
  const { schema: remoteSchema, nodeTypes } = await loadRemote()
  const types = []
  for (const type of Object.values(remoteSchema.getTypeMap())) {
    if (type.name.startsWith("__") || type === remoteSchema.getQueryType()) continue
    if (isUnionType(type)) {
      types.push(
        schema.buildUnionType({
          name: prefix + type.name,
          types: type.getTypes().map((member) => prefix + member.name),
          resolveType: (value) => prefix + value.remoteTypeName,
        }),
      )
      continue
    }
    if (!isObjectType(type)) continue
    const isNode = nodeTypes.has(type.name)
    const fields = { remoteTypeName: "String!" }
    if (isNode) fields.remoteId = "String!"
    for (const field of Object.values(type.getFields())) {
      if (isNode && field.name === "id") continue
      const named = getNamedType(field.type)
      const config = { type: gatsbyTypeOf(field.type, field.name) }
      if (config.type.startsWith("Date")) config.extensions = { dateformat: {} }
      if (nodeTypes.has(named.name)) {
        // a reference: the node is looked up when a query reads the field
        const list = isListType(isNonNullType(field.type) ? field.type.ofType : field.type)
        const gatsbyType = prefix + named.name
        config.resolve = (source, _args, context, info) => {
          const value = source[info.fieldName]
          if (value == null) return null
          return list
            ? context.nodeModel.getNodesByIds({
                ids: value.map((reference) => gatsbyNodeId(createNodeId, reference)),
                type: gatsbyType,
              })
            : context.nodeModel.getNodeById({
                id: gatsbyNodeId(createNodeId, value),
                type: gatsbyType,
              })
        }
      }
      fields[field.name] = config
    }
    types.push(
      schema.buildObjectType({
        name: prefix + type.name,
        fields,
        ...(isNode ? { interfaces: ["Node"] } : {}),
        extensions: { infer: false },
      }),
    )
  }
  actions.createTypes(types)
}

export const sourceNodes = async ({ actions, createNodeId, createContentDigest, reporter }) => {
  const { schema, nodeTypes } = await loadRemote()
  const start = performance.now()
  const sourced = {}
  const { counts } = await execute("{ counts { type count } }")
  const total = Object.fromEntries(counts.map(({ type, count }) => [type, count]))
  // every page of every node type's list is a request, `concurrency` of them at a time
  const requests = []
  for (const [typeName, listField] of nodeTypes) {
    const query = `query LIST_${typeName}($limit: Int!, $offset: Int!) { ${listField}(limit: $limit, offset: $offset) ${selectionOf(schema.getType(typeName), nodeTypes, true)} }`
    sourced[typeName] = 0
    for (let offset = 0; offset < (total[typeName] ?? 0); offset += perPage)
      requests.push({ typeName, listField, query, offset })
  }
  let next = 0
  const lane = async () => {
    while (next < requests.length) {
      const { typeName, listField, query, offset } = requests[next++]
      const data = await execute(query, { limit: perPage, offset })
      for (const entry of data[listField]) {
        actions.createNode({
          ...entry,
          id: gatsbyNodeId(createNodeId, entry),
          parent: null,
          children: [],
          internal: { type: prefix + typeName, contentDigest: createContentDigest(entry) },
        })
        sourced[typeName]++
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, requests.length) }, lane))
  reporter.info(
    `Sourced ${Object.entries(sourced)
      .map(([type, count]) => `${count} ${type}`)
      .join(", ")} from ${apiUrl} in ${((performance.now() - start) / 1000).toFixed(2)}s`,
  )
}

export const createPages = async ({ graphql, actions }) => {
  const { data, errors } = await graphql(`
    {
      allCmsArticle(sort: { publishedAt: DESC }) {
        nodes {
          id
          slug
          ${large ? "publishedAt tags { slug }" : ""}
        }
      }
      allCmsProduct {
        nodes {
          id
          slug
        }
      }
      allCmsLanding {
        nodes {
          id
          slug
        }
      }
      allCmsAuthor {
        nodes {
          id
          slug
        }
      }
      allCmsCategory {
        nodes {
          id
          slug
        }
      }
      allCmsTag {
        nodes {
          id
          slug
        }
      }
      allCmsBrand {
        nodes {
          id
          slug
        }
      }
    }
  `)
  if (errors) throw new Error(errors.map((e) => e.message).join("\n"))
  const template = (name) => path.resolve(`src/templates/${name}.js`)
  const pagesOf = (nodes, base, component) => {
    for (const node of nodes)
      actions.createPage({
        path: `/${base}/${node.slug}/`,
        component,
        context: { id: node.id, slug: node.slug },
      })
  }
  if (large) {
    for (const node of data.allCmsArticle.nodes)
      actions.createPage({
        path: `/articles/${node.slug}/`,
        component: template("article"),
        context: { id: node.id, slug: node.slug, large, tags: node.tags.map((tag) => tag.slug) },
      })
  } else pagesOf(data.allCmsArticle.nodes, "articles", template("article"))
  pagesOf(data.allCmsProduct.nodes, "products", template("product"))
  pagesOf(data.allCmsLanding.nodes, "landing", template("landing"))
  pagesOf(data.allCmsAuthor.nodes, "authors", template("author"))
  pagesOf(data.allCmsCategory.nodes, "categories", template("category"))
  pagesOf(data.allCmsTag.nodes, "tags", template("tag"))
  pagesOf(data.allCmsBrand.nodes, "brands", template("brand"))
  // the articles, 20 a page
  const perList = 20
  const numPages = Math.ceil(data.allCmsArticle.nodes.length / perList)
  for (let i = 0; i < numPages; i++)
    actions.createPage({
      path: i === 0 ? "/" : `/page/${i + 1}/`,
      component: template("list"),
      context: { limit: perList, skip: i * perList, numPages, currentPage: i + 1 },
    })
  if (!large) return
  actions.createPage({ path: "/search/", component: template("search"), context: {} })
  // (the articles are sorted by date: the months from the oldest to the newest)
  const month = (date) => date.slice(0, 7)
  const newest = new Date(data.allCmsArticle.nodes[0].publishedAt)
  const oldest = new Date(data.allCmsArticle.nodes.at(-1).publishedAt)
  for (
    let from = new Date(Date.UTC(oldest.getUTCFullYear(), oldest.getUTCMonth(), 1));
    from <= newest;
  ) {
    const to = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1))
    actions.createPage({
      path: `/archive/${month(from.toISOString()).replace("-", "/")}/`,
      component: template("archive"),
      context: { from: from.toISOString(), to: to.toISOString(), month: month(from.toISOString()) },
    })
    from = to
  }
  for (const node of data.allCmsCategory.nodes)
    actions.createPage({
      path: `/feeds/${node.slug}/`,
      component: template("feed"),
      context: { id: node.id, slug: node.slug },
    })
}
