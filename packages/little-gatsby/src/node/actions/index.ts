import fs from "node:fs"
import path from "node:path"
import { getDataStore, getNode, nodeTypeOf } from "../datastore"
import { store, type Action } from "../redux"
import { reporter } from "../reporter"
import { recordPathDependency } from "../query/dependencies"
import { createContentDigest } from "../utils/content-digest"
import { applyTrailingSlashOption, generateComponentChunkName, slash } from "../utils/paths"
import type { FlattenedPlugin, Node, Page } from "../types"
import { runOnCreateNode, trackCascade, apiRunnerNode } from "../api-runner"
import { createJobV2 } from "./jobs"

type ActionPlugin = { name: string; id?: string; version?: string; [key: string]: unknown }
interface ActionOptions {
  traceId?: string
  parentSpan?: unknown
  [key: string]: unknown
}

/**
 * traceId of develop's createPagesStatefully runs (when page files are added or removed). Like the
 * initial run's, its pages belong to the plugin that created them: develop's createPages refresh
 * leaves them alone. (Gatsby's page-creator keeps its own watcher and creates them with the actions
 * of the initial run instead.)
 */
export const DEV_STATEFUL_TRACE_ID = "dev-createPagesStatefully"
const statefulTraceIds = new Set(["initial-createPagesStatefully", DEV_STATEFUL_TRACE_ID])

const typeOwners = new Map<string, string>()
const componentExistsCache = new Map<string, boolean>()
const reservedContextFields = [
  "path",
  "matchPath",
  "component",
  "componentChunkName",
  "pluginCreator___NODE",
  "pluginCreatorId",
]

export function resetActionCaches() {
  typeOwners.clear()
  componentExistsCache.clear()
}

function pluginDisplayName(plugin?: ActionPlugin | null) {
  if (!plugin) return "An unknown plugin"
  return plugin.name === "default-site-plugin"
    ? `Your site's "gatsby-node"`
    : `The plugin "${plugin.name}"`
}

function nextNodeCounter() {
  return store.getState().status.LAST_NODE_COUNTER + 1
}

function findDescendants(ids: string[], acc: Node[] = []): Node[] {
  for (const id of ids) {
    const child = getNode(id)
    if (!child) continue
    acc.push(child)
    if (child.children?.length) findDescendants(child.children, acc)
  }
  return acc
}

function isSerializable(value: unknown, seen = new Set<unknown>()): boolean {
  if (value === null) return true
  const t = typeof value
  if (t === "function" || t === "symbol") return false
  if (t !== "object") return true
  if (seen.has(value)) return false
  if (value instanceof Date || value instanceof RegExp || Buffer.isBuffer(value)) return true
  seen.add(value)
  for (const v of Array.isArray(value) ? value : Object.values(value as object)) {
    if (v !== undefined && !isSerializable(v, seen)) return false
  }
  seen.delete(value)
  return true
}

function sanitize(value: any, seen = new WeakSet<object>()): any {
  if (value === null || typeof value !== "object") {
    return typeof value === "function" || typeof value === "symbol" ? undefined : value
  }
  if (value instanceof Date || value instanceof RegExp || Buffer.isBuffer(value)) return value
  if (seen.has(value)) return undefined
  seen.add(value)
  if (Array.isArray(value)) return value.map((v) => sanitize(v, seen))
  const out: Record<string, any> = {}
  for (const [k, v] of Object.entries(value)) {
    const s = sanitize(v, seen)
    if (s !== undefined) out[k] = s
  }
  return out
}

const ALLOWED_INTERNAL = new Set([
  "type",
  "contentDigest",
  "mediaType",
  "content",
  "description",
  "ignoreType",
  "counter",
  "contentFilePath",
  "owner",
  "fieldOwners",
])

function validateNode(node: any): string | undefined {
  if (typeof node.id !== "string" || !node.id) return `"id" must be a non-empty string`
  if (!Array.isArray(node.children) || node.children.some((c: unknown) => typeof c !== "string")) {
    return `"children" must be an array of node ids`
  }
  if (node.parent !== null && typeof node.parent !== "string")
    return `"parent" must be a string or null`
  const i = node.internal
  if (!i || typeof i !== "object") return `"internal" is required`
  if (typeof i.type !== "string" || !i.type) return `"internal.type" must be a non-empty string`
  if (typeof i.contentDigest !== "string" || !i.contentDigest)
    return `"internal.contentDigest" must be a string`
  for (const key of Object.keys(i))
    if (!ALLOWED_INTERNAL.has(key)) return `"internal.${key}" is not allowed`
  if (i.content !== undefined && typeof i.content !== "string")
    return `"internal.content" must be a string`
  return undefined
}

const reportedValidationErrors = new Set<string>()

// ---------------------------------------------------------------------------
// Node actions
// ---------------------------------------------------------------------------

function touchNodeActions(
  id: string,
  typeName: string,
  plugin: ActionPlugin | null | undefined,
  actionOptions: ActionOptions,
): { actions: Action[]; created?: Node } {
  return { actions: [{ ...actionOptions, type: "TOUCH_NODE", plugin, payload: id, typeName }] }
}

function createNodeActions(
  nodeInput: any,
  plugin?: ActionPlugin | null,
  actionOptions: ActionOptions = {},
): { actions: Action[]; created?: Node } | undefined {
  if (!nodeInput || typeof nodeInput !== "object") {
    reporter.error(`The node passed to the "createNode" action creator must be an object`)
    return undefined
  }
  let node = nodeInput
  node.internal ??= {}
  if (!Array.isArray(node.children)) node.children = []
  if (!node.parent) node.parent = null
  if (node.internal.owner) {
    reporter.panic(
      `The node internal.owner field is set automatically by Gatsby and not by plugins`,
    )
  }
  if (plugin) node.internal.owner = plugin.name
  const error = validateNode(node)
  if (error) {
    if (!reportedValidationErrors.has(error)) {
      reportedValidationErrors.add(error)
      reporter.error({
        id: "11467",
        context: {
          sourceMessage: `${pluginDisplayName(plugin)} created an invalid node: ${error}\n${JSON.stringify(node, null, 2).slice(0, 2000)}`,
        },
      })
    }
    return undefined
  }
  if (node.fields) {
    throw new Error(
      `Plugins creating nodes can not set data on the reserved field "fields" as this is reserved for plugins which wish to extend your nodes.\n\nNode:\n${JSON.stringify(node, null, 4)}\n\nPlugin that created the node:\n${JSON.stringify(plugin?.name)}`,
    )
  }
  // type ownership
  const type = node.internal.type
  const owner = typeOwners.get(type)
  if (plugin && owner && owner !== plugin.name && !node.internal.ignoreType) {
    reporter.panic(
      `The plugin "${plugin.name}" created a node of a type owned by another plugin.\n\nThe node type "${type}" is owned by "${owner}".`,
    )
  } else if (plugin && !owner) typeOwners.set(type, plugin.name)

  // unchanged: only touched (lazy stores answer this without loading the node). Most nodes of warm
  // builds: they are not stored, so they are not checked for values that cannot be stored
  const ds = getDataStore()
  if (
    typeof ds.getNodeDigest === "function" &&
    ds.getNodeDigest(node.id) === node.internal.contentDigest &&
    nodeTypeOf(node.id) === type
  )
    return touchNodeActions(node.id, type, plugin, actionOptions)
  const oldNode = getNode(node.id)
  if (
    oldNode &&
    oldNode.internal.contentDigest === node.internal.contentDigest &&
    oldNode.internal.type === type
  ) {
    return touchNodeActions(node.id, type, plugin, actionOptions)
  }
  if (!isSerializable(node)) node = sanitize(node)
  const actions: Action[] = []
  if (oldNode) {
    for (const child of findDescendants(oldNode.children)) {
      actions.push({
        ...actionOptions,
        type: "DELETE_NODE",
        plugin,
        payload: child,
        isRecursiveChildrenDelete: true,
      })
    }
  }
  node.internal.counter = nextNodeCounter()
  actions.push({ ...actionOptions, type: "CREATE_NODE", plugin, oldNode, payload: node })
  return { actions, created: node }
}

export function createNode(
  node: any,
  plugin?: ActionPlugin | null,
  actionOptions: ActionOptions = {},
): Promise<unknown> {
  const result = createNodeActions(node, plugin, actionOptions)
  if (!result) return Promise.resolve(undefined)
  store.dispatch(result.actions)
  if (!result.created) return Promise.resolve(undefined)
  return runOnCreateNode(result.created, actionOptions.traceId, actionOptions.parentSpan)
}

export function deleteNode(nodeOrId: any, plugin?: ActionPlugin | null) {
  // Gatsby < 3 signature: deleteNode({ node })
  if (nodeOrId && typeof nodeOrId === "object" && !nodeOrId.id && nodeOrId.node)
    nodeOrId = nodeOrId.node
  const id = typeof nodeOrId === "string" ? nodeOrId : nodeOrId?.id
  const internalNode = getNode(id)
  if (!internalNode) return
  if (
    plugin &&
    internalNode.internal.owner &&
    internalNode.internal.owner !== plugin.name &&
    plugin.name !== "internal-data-bridge"
  ) {
    reporter.warn(
      `${pluginDisplayName(plugin)} deleted node "${id}" which is owned by "${internalNode.internal.owner}"`,
    )
  }
  const actions: Action[] = findDescendants(internalNode.children).map((child) => ({
    type: "DELETE_NODE",
    plugin,
    payload: child,
    isRecursiveChildrenDelete: true,
  }))
  actions.push({ type: "DELETE_NODE", plugin, payload: internalNode })
  store.dispatch(actions)
}

export function touchNode(nodeOrId: any, plugin?: ActionPlugin | null) {
  // Gatsby < 3 signature: touchNode({ nodeId })
  const id = typeof nodeOrId === "string" ? nodeOrId : (nodeOrId?.id ?? nodeOrId?.nodeId)
  if (!id) return
  store.dispatch({ type: "TOUCH_NODE", plugin, payload: id, typeName: nodeOrId?.internal?.type })
}

export function createNodeField(
  { node, name, value }: { node: Node; name?: string; value: unknown },
  plugin?: ActionPlugin | null,
  actionOptions: ActionOptions = {},
) {
  if (!node) throw new Error(`createNodeField requires a "node"`)
  if (!name) throw new Error(`createNodeField requires a "name"`)
  node.internal.fieldOwners ??= {}
  node.fields ??= {}
  const schemaFieldName = name.includes("___NODE") ? name.split("___")[0]! : name
  // the stored node is authoritative: `node` may be an older copy (lazy datastores)
  const stored = getNode(node.id)
  const fieldOwner =
    stored?.internal.fieldOwners?.[schemaFieldName] ?? node.internal.fieldOwners[schemaFieldName]
  const pluginName = plugin?.name ?? "unknown"
  if (fieldOwner && fieldOwner !== pluginName) {
    throw new Error(
      `A plugin tried to update a node field that it doesn't own:\n\nNode id: ${node.id}\nPlugin: ${pluginName}\nname: ${name}\nvalue: ${String(value)}`,
    )
  }
  node.fields[name] = value
  node.internal.fieldOwners[schemaFieldName] = pluginName
  // the stored node with the field, as a copy (sanitized like in createNode: functions, symbols
  // and cycles are dropped, as in Gatsby)
  let payload =
    stored && stored !== node
      ? {
          ...stored,
          fields: { ...stored.fields, [name]: value },
          internal: {
            ...stored.internal,
            fieldOwners: { ...stored.internal.fieldOwners, [schemaFieldName]: pluginName },
          },
        }
      : node
  if (!isSerializable(payload)) payload = sanitize(payload)
  store.dispatch({
    ...actionOptions,
    type: "ADD_FIELD_TO_NODE",
    plugin,
    payload,
    addedField: name,
  })
}

/**
 * Whether createParentChildLink should add the child to the datastore's working copy of the parent
 * (`DataStore.getNodeForUpdate`) instead of writing a changed copy of it: for parents linked again
 * recently (e.g. a JSON or CSV file getting a child per record: each link copied and encoded the
 * whole parent, quadratic in its children) and not read since (a node read since its last write is
 * written as a copy of the object read, with any changes made to it, as before).
 */
function wantsWorkingCopy(node: { id: string }): boolean {
  const ds = getDataStore()
  if (typeof ds.getNodeForUpdate !== "function" || typeof ds.peekNode !== "function") return false
  if (!recentlyChanged.has(node.id)) {
    if (recentlyChanged.size >= 10_000) recentlyChanged.clear()
    recentlyChanged.add(node.id)
    return false
  }
  return ds.peekNode(node.id) === undefined
}
/** ids of parents linked to a child recently */
const recentlyChanged = new Set<string>()

type ChildIndex = { at: Map<string, number>; length: number; last: string }
/**
 * Positions of the ids in long `children` arrays that are passed again (a plugin's parent object,
 * the store's working copy). null: passed once (e.g. a parent read from the store for this link).
 */
const childIndexes = new WeakMap<string[], ChildIndex | null>()
const INDEX_CHILDREN = 32
/**
 * `children.includes(id)`, with an index of the positions of the ids for long arrays passed again:
 * includes() on every link was quadratic (5 s for 20,000 children on Node). An array is indexed the
 * second time it is passed (a parent read from the store for each link has a new array: one scan,
 * like includes()). The index follows this action's pushes (`pushChild`) and adds ids pushed by
 * others at the next call. It is built again when the array shrank, its last indexed id changed, or
 * an indexed id is no longer at its position or shows up again further on (a plugin removed, moved,
 * copied or replaced ids in its own array): ids that were in the array at the last call are always
 * found. An id that is new to the array and that a plugin wrote over another id (directly, or by
 * pushing it and moving it there before the next call) is not seen: linking it pushes it again.
 */
function hasChild(children: string[], id: string): boolean {
  if (children.length < INDEX_CHILDREN) {
    // (shrunk: indexed again once it is long again)
    childIndexes.delete(children)
    return children.includes(id)
  }
  let index = childIndexes.get(children)
  if (index === undefined) {
    childIndexes.set(children, null)
    return children.includes(id)
  }
  if (index && (index.length > children.length || children[index.length - 1] !== index.last))
    index = null
  let at = indexChildren(children, index).get(id)
  if (at !== undefined && children[at] !== id) at = indexChildren(children, null).get(id)
  return at !== undefined
}
/** the index of `children` (from scratch without `index`), with the ids added since */
function indexChildren(children: string[], index: ChildIndex | null): Map<string, number> {
  const added = index !== null
  if (!index) childIndexes.set(children, (index = { at: new Map(), length: 0, last: "" }))
  for (let i = index.length; i < children.length; i++) {
    if (!index.at.has(children[i]!)) index.at.set(children[i]!, i)
    // (an indexed id added again: moved, or a second time, by a plugin, which may have put other
    // ids where it was: the index is built again)
    else if (added) return indexChildren(children, null)
  }
  index.length = children.length
  index.last = children[children.length - 1]!
  return index.at
}
/** `children.push(id)`, and the index of `children` with it */
function pushChild(children: string[], id: string) {
  children.push(id)
  const index = childIndexes.get(children)
  if (index && index.length === children.length - 1 && children[index.length - 1] === index.last) {
    if (!index.at.has(id)) index.at.set(id, index.length)
    index.length = children.length
    index.last = id
  }
}

export function createParentChildLink(
  { parent, child }: { parent: Node; child: { id: string } },
  plugin?: ActionPlugin | null,
) {
  if (!parent || !child) throw new Error(`createParentChildLink requires "parent" and "child"`)
  if (!hasChild(parent.children, child.id)) pushChild(parent.children, child.id)
  // (a string id only: the working copy is encoded later, and a link that can't be encoded must
  // throw here, storing nothing, like a copy of the parent does)
  const work =
    typeof child.id === "string" && wantsWorkingCopy(parent)
      ? getDataStore().getNodeForUpdate!(parent.id)
      : undefined
  if (work) {
    // changed in place: a parent of many children is not copied and encoded for each link
    if (!hasChild(work.children, child.id)) pushChild(work.children, child.id)
    store.dispatch({
      type: "ADD_CHILD_NODE_TO_PARENT_NODE",
      plugin,
      payload: work,
      deferDigest: true,
    })
    return
  }
  const stored = getNode(parent.id)
  // (the stored node with the child, as a copy, like createNodeField)
  const payload =
    stored && stored !== parent
      ? stored.children.includes(child.id)
        ? stored
        : { ...stored, children: [...stored.children, child.id] }
      : parent
  store.dispatch({ type: "ADD_CHILD_NODE_TO_PARENT_NODE", plugin, payload })
}

// ---------------------------------------------------------------------------
// Page actions
// ---------------------------------------------------------------------------

function componentExists(file: string): boolean {
  let exists = componentExistsCache.get(file)
  if (exists === undefined) {
    exists = fs.existsSync(file)
    componentExistsCache.set(file, exists)
  }
  return exists
}

export function createPage(
  page: any,
  plugin?: ActionPlugin | null,
  actionOptions: ActionOptions = {},
) {
  const name = pluginDisplayName(plugin)
  if (!page?.path) {
    reporter.panic({
      id: "11323",
      context: { sourceMessage: `${name} must set the page path when creating a page` },
    })
  }
  if (page.context && typeof page.context === "object") {
    const invalid = reservedContextFields.filter(
      (f) => f in page.context && page.context[f] !== page[f],
    )
    if (invalid.length) {
      reporter.panic({
        id: "11324",
        context: {
          sourceMessage: `${name} used reserved field names in the context object when creating a page:\n${invalid.map((f) => `  * "${f}"`).join("\n")}`,
        },
      })
    }
  }
  if (!page.component) {
    reporter.panic({
      id: "11322",
      context: {
        sourceMessage: `${name} must set the absolute path to the page component when creating a page`,
      },
    })
  }
  const { config, program } = store.getState()
  const [componentFile, contentFilePath] = String(page.component).split("?__contentFilePath=")
  if (!path.isAbsolute(componentFile!)) {
    reporter.panic({
      id: "11326",
      context: {
        sourceMessage: `${name} must set the absolute path to the page component when creating a page.\n\nThe page component path you set was "${page.component}".`,
      },
    })
  }
  if (!componentExists(componentFile!)) {
    reporter.panicOnBuild({
      id: "11325",
      context: {
        sourceMessage: `${name} created a page with a component that doesn't exist.\n\nThe path to the missing component is "${componentFile}"`,
      },
    })
    return
  }
  let component = slash(componentFile!)
  if (contentFilePath) component = `${component}?__contentFilePath=${slash(contentFilePath)}`
  let pagePath: string = page.path
  if (!pagePath.startsWith("/")) pagePath = `/${pagePath}`
  pagePath = applyTrailingSlashOption(pagePath, config.trailingSlash)

  const internalPage: Page = {
    internalComponentName: pagePath === "/" ? "ComponentIndex" : `Component${pagePath}`,
    path: pagePath,
    matchPath: page.matchPath,
    component,
    componentPath: component,
    componentChunkName: generateComponentChunkName(component, program.directory),
    isCreatedByStatefulCreatePages: statefulTraceIds.has(actionOptions.traceId!),
    context: page.context || {},
    updatedAt: Date.now(),
    pluginCreator___NODE: (plugin?.id as string) ?? "",
    pluginCreatorId: (plugin?.id as string) ?? "",
    mode: "SSG",
  }
  if (page.defer) {
    // DSG is not supported – everything is statically generated
    internalPage.defer = true
  }
  if (page.ownerNodeId) internalPage.ownerNodeId = page.ownerNodeId

  const oldPage = store.getState().pages.get(pagePath)
  const alternate = pagePath.endsWith("/") ? pagePath.slice(0, -1) : `${pagePath}/`
  if (pagePath !== "/" && store.getState().pages.has(alternate)) {
    reporter.warn(
      `Non-deterministic routing danger: Attempting to create page: "${pagePath}", but page "${alternate}" already exists`,
    )
  }

  // SitePage node
  const { updatedAt: _u, ...nodeData } = internalPage
  const sitePageNode: any = {
    ...nodeData,
    pageContext: internalPage.context,
    id: `SitePage ${pagePath}`,
    parent: null,
    children: [],
    internal: { type: "SitePage", contentDigest: "" },
  }
  delete sitePageNode.context
  sitePageNode.internal.contentDigest = createContentDigest({
    ...sitePageNode,
    internal: undefined,
  })
  const ds = getDataStore()
  const digest = sitePageNode.internal.contentDigest
  const unchanged =
    typeof ds.getNodeDigest === "function" ? ds.getNodeDigest(sitePageNode.id) === digest : false
  const oldNode = unchanged ? undefined : getNode(sitePageNode.id)
  const actions: Action[] = [
    {
      ...actionOptions,
      type: "CREATE_PAGE",
      contextModified:
        !!oldPage && JSON.stringify(oldPage.context) !== JSON.stringify(internalPage.context),
      componentModified: !!oldPage && oldPage.component !== internalPage.component,
      plugin,
      payload: internalPage,
    },
  ]
  if (unchanged || (oldNode && oldNode.internal.contentDigest === digest)) {
    actions.push({
      ...actionOptions,
      type: "TOUCH_NODE",
      plugin: { name: "internal-data-bridge" },
      payload: sitePageNode.id,
    })
  } else {
    sitePageNode.internal.owner = "internal-data-bridge"
    sitePageNode.internal.counter = nextNodeCounter()
    actions.push({
      ...actionOptions,
      type: "CREATE_NODE",
      plugin: { name: "internal-data-bridge" },
      oldNode,
      payload: sitePageNode,
    })
  }
  store.dispatch(actions)

  // onCreatePage for all other plugins (Gatsby's plugin-runner does this on CREATE_PAGE)
  const run = apiRunnerNode(
    "onCreatePage",
    { page: internalPage, traceId: actionOptions.traceId, parentSpan: actionOptions.parentSpan },
    { pluginSource: plugin?.name },
  )
  trackCascade(actionOptions.traceId, run)
}

export function deletePage(page: { path: string; component?: string }) {
  if (!page?.path) return
  store.dispatch({ type: "DELETE_PAGE", payload: page })
  const node = getNode(`SitePage ${page.path}`)
  if (node)
    store.dispatch({ type: "DELETE_NODE", plugin: { name: "internal-data-bridge" }, payload: node })
}

let warnedSlices = false
/** Gatsby's `createSlice` – Slices are not supported by little-gatsby (`<Slice>` fails the build). */
export function createSlice(
  input: { id: string; component: string; context?: Record<string, unknown> },
  plugin?: ActionPlugin | null,
) {
  if (warnedSlices) return
  warnedSlices = true
  reporter.warn(
    `${pluginDisplayName(plugin)} created the slice "${input?.id}": Gatsby Slices are not supported by little-gatsby. Render the slice component directly (its sliceContext as props, its query as useStaticQuery or part of the page query). Pages rendering <Slice> fail to build; <Slice allowEmpty> renders nothing.`,
  )
}

export function createRedirect(redirect: Record<string, any>, plugin?: ActionPlugin | null) {
  const { fromPath, toPath, isPermanent = false, redirectInBrowser = false, ...rest } = redirect
  if (!fromPath || !toPath) reporter.panic(`createRedirect requires "fromPath" and "toPath"`)
  const { program, config } = store.getState()
  const prefix = program.prefixPaths ? config.pathPrefix : ""
  const applyPrefix = (p: string) =>
    prefix && p.startsWith("/") && !p.startsWith(prefix) ? `${prefix}${p}` : p
  store.dispatch({
    type: "CREATE_REDIRECT",
    plugin,
    payload: {
      fromPath: applyPrefix(fromPath),
      toPath: applyPrefix(toPath),
      isPermanent,
      redirectInBrowser,
      ...rest,
    },
  })
}

// ---------------------------------------------------------------------------
// Misc actions
// ---------------------------------------------------------------------------

const simple = (type: string) => (payload: unknown, plugin?: ActionPlugin | null) =>
  store.dispatch({ type, plugin, payload })

const babelStageWarned = new Set<string>()
const babelAction = (type: string) => (payload: any, plugin?: ActionPlugin | null) => {
  const key = `${plugin?.name}:${type}`
  if (!babelStageWarned.has(key)) {
    babelStageWarned.add(key)
    reporter.verbose(
      `${pluginDisplayName(plugin)} called ${type.toLowerCase()} – little-gatsby does not use Babel, the setting is recorded but has no effect.`,
    )
  }
  store.dispatch({ type, plugin, payload })
}

const jobsV1Reported = new Set<string>()
/** Gatsby's Jobs API v1 (deprecated since Gatsby 2 for createJobV2) only reported progress: a no-op here */
const jobV1Action = (name: string) => (_job: unknown, plugin?: ActionPlugin | null) => {
  const key = plugin?.name ?? ""
  if (jobsV1Reported.has(key)) return
  jobsV1Reported.add(key)
  reporter.verbose(
    `${pluginDisplayName(plugin)} called ${name}: the deprecated Jobs API v1 has no effect in little-gatsby (createJobV2 runs jobs).`,
  )
}

export const publicActions = {
  createNode,
  deleteNode,
  touchNode,
  createNodeField,
  createParentChildLink,
  createPage,
  deletePage,
  createRedirect,
  createJobV2,
  createJob: jobV1Action("createJob"),
  setJob: jobV1Action("setJob"),
  endJob: jobV1Action("endJob"),
  setPluginStatus: simple("SET_PLUGIN_STATUS"),
  setWebpackConfig: simple("SET_WEBPACK_CONFIG"),
  replaceWebpackConfig: simple("REPLACE_WEBPACK_CONFIG"),
  setBabelOptions: babelAction("SET_BABEL_OPTIONS"),
  setBabelPlugin: babelAction("SET_BABEL_PLUGIN"),
  setBabelPreset: babelAction("SET_BABEL_PRESET"),
  setRequestHeaders: (
    payload: { domain: string; headers: Record<string, string> },
    plugin?: ActionPlugin | null,
  ) => store.dispatch({ type: "SET_REQUEST_HEADERS", plugin, payload }),
  addGatsbyImageSourceUrl: (_sourceUrl: string) => {},
  createServerVisitedPage: (_chunkName: string) => {},
  createPageDependency: (args: { path?: string; nodeId?: string; connection?: string }) =>
    recordPathDependency(args?.path, { nodeId: args?.nodeId, connection: args?.connection }),
  // node manifests were read by Gatsby Cloud's Content Sync previews: nothing to do for a static build
  unstable_createNodeManifest: (_manifest: unknown) => {},
  enableStatefulSourceNodes: (plugin?: ActionPlugin | null) =>
    store.dispatch({ type: "ENABLE_STATEFUL_SOURCE_PLUGIN", plugin }),
}

export const restrictedActions = {
  createTypes: (types: unknown, plugin?: ActionPlugin | null) =>
    store.dispatch({ type: "CREATE_TYPES", plugin, payload: types }),
  createFieldExtension: (extension: any, plugin?: ActionPlugin | null) => {
    const name = extension?.name
    if (!name) {
      reporter.error(`The provided field extension must have a "name" property.`)
      return
    }
    const reserved = ["infer", "dontInfer", "mimeTypes", "childOf", "nodeInterface", "deprecated"]
    if (reserved.includes(name)) {
      reporter.error(`The extension name "${name}" is reserved for internal use.`)
      return
    }
    store.dispatch({ type: "CREATE_FIELD_EXTENSION", plugin, payload: { name, extension } })
  },
  addThirdPartySchema: ({ schema }: { schema: unknown }, plugin?: ActionPlugin | null) =>
    store.dispatch({ type: "ADD_THIRD_PARTY_SCHEMA", plugin, payload: schema }),
  printTypeDefinitions: (options: Record<string, unknown> = {}, plugin?: ActionPlugin | null) =>
    store.dispatch({
      type: "PRINT_SCHEMA_REQUESTED",
      plugin,
      payload: { path: "schema.gql", include: {}, exclude: {}, withFieldTypes: true, ...options },
    }),
  createResolverContext: (context: Record<string, unknown>, plugin?: ActionPlugin | null) =>
    store.dispatch({ type: "CREATE_RESOLVER_CONTEXT", plugin, payload: context }),
  createSlice,
  // the allow-list of Image CDN URLs (Image CDN is not supported)
  addRemoteFileAllowedUrl: (_url: string | string[]) => {},
}

const restrictions: Record<
  keyof typeof restrictedActions,
  { allowed: string[]; deprecated?: string[] }
> = {
  createTypes: {
    allowed: ["createSchemaCustomization"],
    deprecated: ["onPreInit", "onPreBootstrap", "sourceNodes"],
  },
  createFieldExtension: { allowed: ["createSchemaCustomization"], deprecated: ["sourceNodes"] },
  addThirdPartySchema: {
    allowed: ["createSchemaCustomization"],
    deprecated: ["onPreInit", "onPreBootstrap", "sourceNodes"],
  },
  printTypeDefinitions: { allowed: ["createSchemaCustomization"] },
  createResolverContext: { allowed: ["createSchemaCustomization"] },
  createSlice: { allowed: ["createPages"] },
  addRemoteFileAllowedUrl: {
    allowed: ["onPreInit", "onPreBootstrap", "onPluginInit", "createSchemaCustomization"],
  },
}

function restrictedFor(api: string) {
  const out: Record<string, (...args: any[]) => any> = {}
  for (const [name, action] of Object.entries(restrictedActions)) {
    const r = restrictions[name as keyof typeof restrictedActions]
    if (r.allowed.includes(api)) out[name] = action
    else if (r.deprecated?.includes(api)) {
      out[name] = (...args: any[]) => {
        reporter.warn(
          `Calling "${name}" in the "${api}" API is deprecated. Please use: ${r.allowed.join(", ")}.`,
        )
        return (action as any)(...args)
      }
    } else {
      out[name] = () =>
        reporter.panic(
          `"${name}" is only available in the following APIs: ${r.allowed.join(", ")}. It was called in "${api}".`,
        )
    }
  }
  return out
}

const boundCache = new Map<string, Record<string, any>>()

/**
 * Returns the action creators bound to the calling plugin, with Gatsby's
 * "double binding" semantics (callers may override the plugin argument).
 */
export function getActionsForApi(
  api: string,
  plugin: FlattenedPlugin | ActionPlugin,
  actionOptions: ActionOptions = {},
) {
  const key = `${plugin.name}|${api}|${actionOptions.traceId ?? ""}`
  const cached = boundCache.get(key)
  if (cached) return cached
  const all: Record<string, (...args: any[]) => any> = { ...publicActions, ...restrictedFor(api) }
  const pluginRef: ActionPlugin = {
    name: plugin.name,
    id: (plugin as any).id,
    version: (plugin as any).version,
  }
  const bound: Record<string, any> = {}
  for (const [name, action] of Object.entries(all)) {
    bound[name] = (...args: any[]) => {
      if (args.length === 0) return action(pluginRef, actionOptions)
      if (args.length === 1) return action(args[0], pluginRef, actionOptions)
      if (args.length === 2) return action(args[0], args[1] ?? pluginRef, actionOptions)
      return action(args[0], args[1] ?? pluginRef, args[2] ?? actionOptions)
    }
  }
  // createPage in createPages: warn if called after the API finished (Gatsby does the same)
  boundCache.set(key, bound)
  return bound
}

export function clearBoundActionCache() {
  boundCache.clear()
}
