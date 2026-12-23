import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import {
  GraphQLScalarType,
  isIntrospectionType,
  isNamedType,
  isSpecifiedScalarType,
  parse,
  printSchema,
  type GraphQLSchema,
} from "../gql"
import {
  EnumTypeComposer,
  GraphQLJSON,
  InputTypeComposer,
  InterfaceTypeComposer,
  ObjectTypeComposer,
  ScalarTypeComposer,
  SchemaComposer,
  UnionTypeComposer,
} from "graphql-compose"
import { apiRunnerNode } from "../api-runner"
import { getDataStore, getNodesByType } from "../datastore"
import type { QueryDependencies } from "../query/dependencies"
import { clearChangedNodeTypes, getChangedNodeTypes, getStoreEpoch, store } from "../redux"
import { reporter } from "../reporter"
import { GraphQLDate } from "./date"
import {
  builtInFieldExtensions,
  defaultFieldResolver,
  processFieldExtensions,
  registerFieldExtensionDirectives,
  type FieldExtension,
} from "./extensions"
import {
  collectParentTypes,
  collectTypeMetadata,
  countTypeMetadata,
  inferTypeFields,
  resetInferenceMemo,
  type TypeMetadata,
} from "./infer"
import { isRootFree, rootFree, sharedArgs, updateInlineRootsNeeded } from "./inline-objects"
import { fieldNames } from "./naming"
import { LocalNodeModel } from "./node-model"
import {
  createChildField,
  createChildrenField,
  findManyPaginatedResolver,
  findOneResolver,
} from "./resolvers"
import { isGatsbyType } from "./type-builders"
import { getConnection, getFilterInput, getSortInput, removeEmptyInputs } from "./types"

type AnyTC = ObjectTypeComposer<any, any> | InterfaceTypeComposer<any, any>

let currentSchema: GraphQLSchema | null = null
/**
 * The resolver context (createResolverContext) the current schema was built with: queries keep it
 * while createSchemaCustomization runs again (develop's /__refresh clears the customization first)
 */
let currentContext: Record<string, unknown> | null = null

export function getSchema(): GraphQLSchema {
  if (!currentSchema) throw new Error("The GraphQL schema has not been built yet")
  return currentSchema
}

const fingerprints = new WeakMap<GraphQLSchema, string>()
/**
 * A hash of the schema's types as SDL (what validating a query depends on): the same for a schema
 * built again from the same types, as develop does on every data change.
 */
export function schemaFingerprint(schema: GraphQLSchema): string {
  let fingerprint = fingerprints.get(schema)
  if (fingerprint === undefined) {
    fingerprint = crypto.createHash("sha1").update(printSchema(schema)).digest("hex")
    fingerprints.set(schema, fingerprint)
  }
  return fingerprint
}

/**
 * Gatsby 5's built-in scalar for gatsby-plugin-image data. Plugins (gatsby-plugin-image,
 * gatsby-transformer-sharp, Contentful, …) declare `gatsbyImageData: GatsbyImageData!` when gatsby
 * has the `graphql-typegen` feature (and JSON! otherwise): it is a JSON value under another name.
 */
const GraphQLGatsbyImageData = new GraphQLScalarType({
  name: "GatsbyImageData",
  serialize: GraphQLJSON.serialize,
  parseValue: GraphQLJSON.parseValue,
  parseLiteral: GraphQLJSON.parseLiteral,
})

function addBuiltInTypes(sc: SchemaComposer<any>) {
  sc.add(GraphQLDate)
  sc.add(GraphQLJSON)
  sc.add(GraphQLGatsbyImageData)
  sc.createObjectTC({
    name: "Internal",
    fields: {
      content: "String",
      contentDigest: "String!",
      description: "String",
      fieldOwners: {
        type: "[String]",
        resolve: rootFree((s: any) => (s.fieldOwners ? Object.keys(s.fieldOwners) : null)),
      },
      ignoreType: "Boolean",
      mediaType: "String",
      owner: "String!",
      type: "String!",
      contentFilePath: "String",
    },
  })
  sc.set("Internal", sc.getOTC("Internal"))
  const nodeInterface = sc.createInterfaceTC({
    name: "Node",
    description: "Node Interface",
    fields: {
      id: "ID!",
      parent: { type: "Node", resolve: parentResolver },
      children: { type: "[Node!]!", resolve: childrenResolver },
      internal: "Internal!",
    },
  })
  nodeInterface.setResolveType(nodeTypeOfValue)
  sc.set("Node", nodeInterface)
}

/** a resolver that never looks up root nodes nor changes its arguments */
function rootFreeShared<F extends Function>(resolve: F): F {
  return sharedArgs(rootFree(resolve))
}

/** the default resolveType of abstract types: the node's type */
const nodeTypeOfValue = rootFree((value: any) => value?.internal?.type)

const parentResolver = rootFreeShared(function parentResolver(
  source: any,
  _args: unknown,
  context: any,
) {
  return source.parent ? context.nodeModel.getNodeById({ id: source.parent }) : null
})
const childrenResolver = rootFreeShared(function childrenResolver(
  source: any,
  _args: unknown,
  context: any,
) {
  return context.nodeModel.getNodesByIds({ ids: source.children ?? [] })
})

function applyTypeDirectives(tc: any) {
  if (!(tc instanceof ObjectTypeComposer) && !(tc instanceof InterfaceTypeComposer)) return
  for (const d of tc.getDirectives()) {
    if (d.name === "dontInfer") tc.setExtension("infer", false)
    else if (d.name === "infer") tc.setExtension("infer", true)
    else if (d.name === "mimeTypes") tc.setExtension("mimeTypes", d.args ?? {})
    else if (d.name === "childOf") tc.setExtension("childOf", d.args ?? {})
    else if (d.name === "nodeInterface") tc.setExtension("nodeInterface", true)
  }
  tc.setDirectives(
    tc
      .getDirectives()
      .filter(
        (d: any) =>
          !["dontInfer", "infer", "mimeTypes", "childOf", "nodeInterface"].includes(d.name),
      ),
  )
}

/**
 * Removes a type composer from the schema composer's storage. graphql-compose registers every
 * composer it creates (`typeMapper.makeSchemaDef`, `createTemp(…, sc)`) under its GraphQL type
 * and itself; a definition that was merged into an existing type (or ignored) must not stay
 * there: buildSchema adds stored implementations of interfaces, so it would end up in the schema
 * as a second type of the same name ("Schema must contain uniquely named types").
 */
function forgetTypeComposer(sc: SchemaComposer<any>, tc: unknown) {
  const keys: unknown[] = []
  sc.forEach((value, key) => {
    if (value === tc) keys.push(key)
  })
  for (const key of keys) sc.delete(key)
}

/** The type composer registered under `name`, looked up before a new definition is created. */
function definedType(sc: SchemaComposer<any>, name: unknown): any {
  return typeof name === "string" && sc.has(name) ? sc.get(name) : undefined
}

/**
 * Adds a type definition, or merges it into `existing` – the type of that name defined before.
 * (`existing` must be looked up before `incoming` is created: graphql-compose's SDL conversion
 * registers the new composer under the name, replacing the earlier definition.)
 */
function mergeInto(
  sc: SchemaComposer<any>,
  incoming: any,
  pluginName: string | undefined,
  existing: any,
) {
  const name = incoming.getTypeName()
  applyTypeDirectives(incoming)
  if (!existing || existing === incoming) {
    if (pluginName) incoming.setExtension("plugin", pluginName)
    sc.add(incoming)
    sc.set(name, incoming)
    return
  }
  sc.set(name, existing)
  try {
    mergeIntoExisting(sc, existing, incoming, pluginName)
  } finally {
    // the definition that lost leaves the storage: incoming when it was merged or ignored,
    // existing when incoming replaced it
    forgetTypeComposer(sc, sc.get(name) === incoming ? existing : incoming)
  }
}

function mergeIntoExisting(
  sc: SchemaComposer<any>,
  existing: any,
  incoming: any,
  pluginName: string | undefined,
) {
  const name = incoming.getTypeName()
  const owner = existing.getExtension?.("plugin")
  const canMerge =
    !pluginName ||
    pluginName === "default-site-plugin" ||
    !owner ||
    owner === pluginName ||
    existing.getExtension?.("createdFrom") === "inference"
  // like Gatsby: another plugin's definition is merged too, with a warning
  if (!canMerge)
    reporter.warn(
      `Plugin \`${pluginName}\` has customized the GraphQL type \`${name}\`, which has already been defined by the plugin \`${owner}\`. This could potentially cause conflicts.`,
    )
  if (
    (existing instanceof ObjectTypeComposer || existing instanceof InterfaceTypeComposer) &&
    (incoming instanceof ObjectTypeComposer || incoming instanceof InterfaceTypeComposer)
  ) {
    for (const fieldName of incoming.getFieldNames()) {
      const config = incoming.getField(fieldName)
      if (existing.hasField(fieldName)) existing.extendField(fieldName, config as any)
      else existing.setField(fieldName, config as any)
    }
    if (incoming instanceof ObjectTypeComposer && existing instanceof ObjectTypeComposer) {
      // getInterfaces() can hold ThunkComposers (SDL / lazy refs), which
      // hasInterface()/getComposeTypeName() can't resolve — merge by name.
      existing.addInterfaces(incoming.getInterfaces().map((i) => i.getTypeName()))
    }
    for (const [k, v] of Object.entries(incoming.getExtensions())) existing.setExtension(k, v)
    if (incoming.getDescription()) existing.setDescription(incoming.getDescription())
  } else if (existing instanceof UnionTypeComposer && incoming instanceof UnionTypeComposer) {
    existing.addTypes(incoming.getTypeNames())
  } else if (existing instanceof EnumTypeComposer && incoming instanceof EnumTypeComposer) {
    existing.addFields(incoming.getFields())
  } else if (existing instanceof InputTypeComposer && incoming instanceof InputTypeComposer) {
    existing.addFields(incoming.getFields())
  } else {
    sc.set(name, incoming)
  }
}

/** the fields of Gatsby 5's built-in File and Directory types */
const fileFields = `
    sourceInstanceName: String!
    absolutePath: String!
    relativePath: String!
    extension: String!
    size: Int!
    prettySize: String!
    modifiedTime: Date! @dateformat
    accessTime: Date! @dateformat
    changeTime: Date! @dateformat
    birthTime: Date! @dateformat
    root: String!
    dir: String!
    base: String!
    ext: String!
    name: String!
    relativeDirectory: String!
    dev: Int!
    mode: Int!
    nlink: Int!
    uid: Int!
    gid: Int!
    rdev: Int!
    ino: Float!
    atimeMs: Float!
    mtimeMs: Float!
    ctimeMs: Float!
    atime: Date! @dateformat
    mtime: Date! @dateformat
    ctime: Date! @dateformat
    birthtime: Date @deprecated(reason: "Use \`birthTime\` instead")
    birthtimeMs: Float @deprecated(reason: "Use \`birthTime\` instead")`

/**
 * Gatsby's built-in File and Directory node types: they exist without File nodes too (e.g. for a
 * plugin's createResolvers on `File`, like gatsby-transformer-sharp's, on a site without
 * gatsby-source-filesystem). Plugins' and the site's createTypes merge into them.
 */
function addBuiltInNodeTypes(sc: SchemaComposer<any>) {
  const doc = parse(`type File implements Node @infer {${fileFields}
  }
  type Directory implements Node @dontInfer {${fileFields}
  }`)
  for (const node of doc.definitions) {
    const tc = sc.typeMapper.makeSchemaDef(node as any)
    if (!tc) continue
    tc.setExtension("builtIn", true)
    mergeInto(sc, tc, undefined, undefined)
  }
}

function addUserTypes(sc: SchemaComposer<any>) {
  const { types } = store.getState().schemaCustomization
  for (const { typeOrTypeDef, plugin } of types) {
    const pluginName = plugin?.name
    const add = (def: unknown) => {
      try {
        if (typeof def === "string") {
          const doc = parse(def)
          for (const node of doc.definitions) {
            const kind = node.kind as string
            if (kind.endsWith("Extension")) {
              const tc = sc.typeMapper.makeSchemaDef(node as any)
              if (tc) applyTypeDirectives(tc)
              continue
            }
            const existing = definedType(sc, (node as any).name?.value)
            const tc = sc.typeMapper.makeSchemaDef(node as any)
            if (tc) mergeInto(sc, tc, pluginName, existing)
          }
        } else if (isGatsbyType(def)) {
          let tc: any
          const config = { ...def.config }
          const existing = definedType(sc, config.name)
          switch (def.kind) {
            case "OBJECT":
              tc = ObjectTypeComposer.createTemp(config, sc)
              break
            case "INTERFACE":
              tc = InterfaceTypeComposer.createTemp(config, sc)
              break
            case "UNION":
              tc = UnionTypeComposer.createTemp(config, sc)
              break
            case "INPUT_OBJECT":
              tc = InputTypeComposer.createTemp(config, sc)
              break
            case "ENUM":
              tc = EnumTypeComposer.createTemp(config, sc)
              break
            case "SCALAR":
              tc = ScalarTypeComposer.createTemp(config, sc)
              break
          }
          if (tc) mergeInto(sc, tc, pluginName, existing)
        } else if (def && isNamedType(def as any)) {
          const existing = definedType(sc, (def as any).name)
          mergeInto(sc, sc.createTempTC(def as any), pluginName, existing)
        } else if (Array.isArray(def)) {
          def.forEach(add)
        }
      } catch (e) {
        reporter.panicOnBuild({
          id: "85901",
          context: {
            sourceMessage: `Error in createTypes${pluginName ? ` (plugin "${pluginName}")` : ""}: ${(e as Error).message}`,
          },
          error: e,
        })
      }
    }
    add(typeOrTypeDef)
  }
}

function isNodeType(tc: unknown): tc is ObjectTypeComposer<any, any> {
  return tc instanceof ObjectTypeComposer && tc.hasInterface("Node")
}

function isNodeInterface(tc: unknown): tc is InterfaceTypeComposer<any, any> {
  if (!(tc instanceof InterfaceTypeComposer) || tc.getTypeName() === "Node") return false
  return !!tc.getExtension("nodeInterface") || tc.hasInterface?.("Node")
}

function addNodeInterfaceFields(tc: ObjectTypeComposer<any, any>) {
  tc.addInterfaces(["Node"])
  tc.setField("id", { type: "ID!" } as any)
  tc.setField("parent", { type: "Node", resolve: parentResolver } as any)
  tc.setField("children", { type: "[Node!]!", resolve: childrenResolver } as any)
  tc.setField("internal", { type: "Internal!" } as any)
}

function addThirdPartySchemas(sc: SchemaComposer<any>) {
  for (const schema of store.getState().schemaCustomization.thirdPartySchemas as GraphQLSchema[]) {
    const queryType = schema.getQueryType()
    if (!queryType) continue
    const queryTC = sc.createTempTC(queryType) as ObjectTypeComposer<any, any>
    for (const fieldName of queryTC.getFieldNames()) {
      if (queryTC.getFieldTC(fieldName).getTypeName() === queryType.name)
        queryTC.extendField(fieldName, { type: "Query", resolve: () => ({}) } as any)
    }
    sc.Query.addFields(queryTC.getFields())
    for (const [name, type] of Object.entries(schema.getTypeMap())) {
      if (
        type === queryType ||
        isSpecifiedScalarType(type as any) ||
        isIntrospectionType(type as any) ||
        name === "Date" ||
        name === "JSON"
      )
        continue
      const tc: any = sc.createTC(type as any)
      if (tc instanceof ObjectTypeComposer || tc instanceof InterfaceTypeComposer) {
        for (const fieldName of tc.getFieldNames()) {
          if (tc.getFieldTC(fieldName).getTypeName() === queryType.name)
            tc.extendField(fieldName, { type: "Query", resolve: () => ({}) } as any)
        }
      }
      tc.setExtension("createdFrom", "thirdPartySchema")
      sc.addSchemaMustHaveType(tc)
    }
  }
}

function addChildrenFields(sc: SchemaComposer<any>, metadata: Map<string, TypeMetadata>) {
  const parentToChildren = new Map<string, Set<string>>()
  const add = (parent: string, child: string) => {
    let set = parentToChildren.get(parent)
    if (!set) parentToChildren.set(parent, (set = new Set()))
    set.add(child)
  }
  for (const meta of metadata.values()) for (const p of meta.parentTypes) add(p, meta.typeName)
  // @childOf(types: [...], mimeTypes: [...]) declarations
  const mimeTypeChildren = new Map<string, Set<string>>()
  sc.forEach((tc) => {
    if (!(tc instanceof ObjectTypeComposer)) return
    const childOf = tc.getExtension("childOf") as
      | { types?: string[]; mimeTypes?: string[] }
      | undefined
    if (!childOf) return
    for (const parent of childOf.types ?? []) add(parent, tc.getTypeName())
    for (const mime of childOf.mimeTypes ?? []) {
      let set = mimeTypeChildren.get(mime)
      if (!set) mimeTypeChildren.set(mime, (set = new Set()))
      set.add(tc.getTypeName())
    }
  })
  if (mimeTypeChildren.size) {
    sc.forEach((tc) => {
      if (!(tc instanceof ObjectTypeComposer)) return
      const declared =
        (tc.getExtension("mimeTypes") as { types?: string[] } | undefined)?.types ?? []
      const observed = metadata.get(tc.getTypeName())?.mediaTypes ?? new Set<string>()
      for (const mime of [...declared, ...observed]) {
        for (const child of mimeTypeChildren.get(mime) ?? []) add(tc.getTypeName(), child)
      }
    })
  }
  for (const [parent, children] of parentToChildren) {
    if (!sc.has(parent)) continue
    const tc: any = sc.getAnyTC(parent)
    if (!(tc instanceof ObjectTypeComposer || tc instanceof InterfaceTypeComposer)) continue
    for (const child of children) {
      if (!sc.has(child)) continue
      const childField = fieldNames.convenienceChild(child)
      const childrenField = fieldNames.convenienceChildren(child)
      if (!tc.hasField(childField)) tc.addFields({ [childField]: createChildField(child) as any })
      if (!tc.hasField(childrenField))
        tc.addFields({ [childrenField]: createChildrenField(child) as any })
    }
  }
}

function addTypeToRootQuery(sc: SchemaComposer<any>, tc: AnyTC) {
  const typeName = tc.getTypeName()
  const filterInput = getFilterInput(sc, tc)
  const sortInput = getSortInput(sc, tc)
  const connection = getConnection(sc, tc)
  const args: Record<string, any> = {}
  for (const name of filterInput.getFieldNames()) args[name] = filterInput.getField(name)
  sc.Query.addFields({
    [fieldNames.query(typeName)]: { type: tc, args, resolve: rootFree(findOneResolver(typeName)) },
    [fieldNames.queryAll(typeName)]: {
      type: connection.getTypeNonNull(),
      args: { filter: filterInput, sort: sortInput.getTypePlural(), skip: "Int", limit: "Int" },
      resolve: rootFree(findManyPaginatedResolver(typeName)),
    },
  })
}

async function addCustomResolveFunctions(sc: SchemaComposer<any>) {
  const intermediateSchema = sc.buildSchema()
  const changed = new Set<AnyTC>()
  const createResolvers = (
    resolvers: Record<string, Record<string, any>>,
    { ignoreNonexistentTypes = false } = {},
  ) => {
    for (const [typeName, fields] of Object.entries(resolvers ?? {})) {
      if (!sc.has(typeName)) {
        if (!ignoreNonexistentTypes) {
          reporter.warn(
            `\`createResolvers\` passed resolvers for type \`${typeName}\` that doesn't exist in the schema. Use \`createTypes\` to add the type before adding resolvers.`,
          )
        }
        continue
      }
      const tc: any = sc.getAnyTC(typeName)
      if (!(tc instanceof ObjectTypeComposer || tc instanceof InterfaceTypeComposer)) continue
      changed.add(tc)
      for (const [fieldName, fieldConfig] of Object.entries(fields)) {
        if (tc.hasField(fieldName)) {
          const original = tc.getFieldConfig(fieldName)
          const originalTypeName = String(original.type)
          const newTypeName = fieldConfig.type
            ? Array.isArray(fieldConfig.type)
              ? `[${fieldConfig.type[0]}]`
              : String(fieldConfig.type)
            : undefined
          if (
            !newTypeName ||
            newTypeName.replace(/!/g, "") === originalTypeName.replace(/!/g, "") ||
            tc.getExtension("createdFrom") === "thirdPartySchema"
          ) {
            const newConfig: Record<string, any> = {}
            if (fieldConfig.type) newConfig.type = fieldConfig.type
            if (fieldConfig.args) newConfig.args = fieldConfig.args
            if (fieldConfig.resolve) {
              const originalResolver = original.resolve ?? defaultFieldResolver
              const resolve = (source: any, args: any, context: any, info: any) =>
                fieldConfig.resolve(source, args, context, { ...info, originalResolver })
              // (root free only when both resolvers are, e.g. goatly's own `Site.buildTime`)
              newConfig.resolve =
                isRootFree(fieldConfig.resolve) && isRootFree(original.resolve)
                  ? rootFree(resolve)
                  : resolve
            }
            tc.extendField(fieldName, newConfig)
          } else {
            reporter.warn(
              `\`createResolvers\` passed resolvers for field \`${typeName}.${fieldName}\` with type \`${newTypeName}\`. Such a field with type \`${originalTypeName}\` already exists on the type. Use \`createTypes\` to override type fields.`,
            )
          }
        } else {
          tc.addFields({ [fieldName]: fieldConfig })
        }
      }
    }
  }
  await apiRunnerNode("createResolvers", {
    intermediateSchema,
    createResolvers,
    traceId: "initial-createResolvers",
  })
  // The intermediate schema resolved the fields of its GraphQL types, and the final schema reuses
  // these types: graphql-compose gives a type its changed fields only in getType(), which the
  // final build calls for the root and node types, but not for a type that only a field leads to
  // (an SDL type like `type Img { src: String }`).
  for (const tc of changed) tc.getType()
}

function printTypeDefinitions(sc: SchemaComposer<any>, directory: string) {
  const config = store.getState().schemaCustomization.printConfig as any
  if (!config) return
  const target = path.resolve(directory, config.path ?? "schema.gql")
  if (fs.existsSync(target)) {
    reporter.warn(`Printing type definitions aborted. The file "${config.path}" already exists.`)
    return
  }
  const include: string[] | undefined = config.include?.types
  const exclude: string[] = config.exclude?.types ?? []
  const sdl: string[] = []
  sc.forEach((tc) => {
    if (!(tc instanceof ObjectTypeComposer) || tc.getTypeName() === "Query") return
    const name = tc.getTypeName()
    if (include && !include.includes(name)) return
    if (exclude.includes(name)) return
    if (!tc.hasInterface("Node")) return
    // (like Gatsby: not its built-in types)
    if (tc.getExtension("builtIn")) return
    sdl.push(
      tc
        .toSDL({ omitDescriptions: true })
        .replace(/^type (\w+) implements Node/, "type $1 implements Node @dontInfer"),
    )
  })
  fs.writeFileSync(target, `${[...new Set(sdl)].join("\n\n")}\n`)
  reporter.info(`Printed type definitions to ${config.path}`)
}

/**
 * Builds the Gatsby compatible GraphQL schema from createTypes definitions,
 * inferred node data, plugin field extensions and resolvers.
 */
let inferenceSnapshot: Map<string, TypeMetadata> | undefined
let lastInferenceMetadata: Map<string, TypeMetadata> | undefined

/** inference results of the last schema build (main thread → query workers) */
export function getInferenceMetadata() {
  return lastInferenceMetadata
}

/** use inference results of another thread instead of scanning the nodes (same nodes!) */
export function setInferenceSnapshot(snapshot: Map<string, TypeMetadata> | undefined) {
  inferenceSnapshot = snapshot
}

/**
 * Inference results to start from: types without node changes since (see
 * `getChangedNodeTypes`) are not scanned again. Set after each schema build, and at start-up from
 * the previous build's results when its nodes were restored.
 */
let inferenceBaseline:
  | { ds: object; epoch: number; metadata: Map<string, TypeMetadata> }
  | undefined

export function setInferenceBaseline(metadata: Map<string, TypeMetadata> | undefined) {
  inferenceBaseline = metadata
    ? { ds: getDataStore(), epoch: getStoreEpoch(), metadata }
    : undefined
}

export async function buildSchema(): Promise<GraphQLSchema> {
  resetInferenceMemo()
  // (inline objects are tracked while the schema is built: until the new one is checked)
  updateInlineRootsNeeded(undefined)
  const state = store.getState()
  const context = state.schemaCustomization.context
  const sc = new SchemaComposer<any>()
  addBuiltInTypes(sc)
  const extensions: Record<string, FieldExtension> = {
    ...builtInFieldExtensions,
    ...state.schemaCustomization.fieldExtensions,
  }
  registerFieldExtensionDirectives(sc, extensions)
  addBuiltInNodeTypes(sc)
  addUserTypes(sc)

  // node types: everything in the datastore + declared node types
  const ds = getDataStore()
  const metadata = new Map<string, TypeMetadata>()
  const typeNames = new Set<string>(ds.getTypes())
  const baseline =
    inferenceBaseline?.ds === ds && inferenceBaseline.epoch === getStoreEpoch()
      ? inferenceBaseline.metadata
      : undefined
  const changed = getChangedNodeTypes()
  const reusable = (typeName: string) => {
    if (!baseline || changed.has(typeName)) return undefined
    const meta = baseline.get(typeName)
    // (a count-only result of a type that was `@dontInfer` then is no use when it is inferred now)
    if (!meta || meta.countOnly || meta.nodeCount !== ds.countNodes(typeName)) return undefined
    // the parent types depend on other nodes (a parent created or retyped later)
    return { ...meta, parentTypes: collectParentTypes(typeName) }
  }
  sc.forEach((tc) => {
    if (isNodeType(tc)) typeNames.add(tc.getTypeName())
  })
  for (const typeName of typeNames) {
    const tc = sc.getOrCreateOTC(typeName)
    if (!tc.hasInterface("Node")) tc.addInterfaces(["Node"])
    // query workers get the main thread's inference results (no scan over all nodes per worker)
    // (and types without node changes keep their results: no scan over unchanged nodes)
    // `@dontInfer` types: no scan over their nodes at all (only the count is needed)
    const infer = tc.getExtension("infer") !== false
    const snapshot = inferenceSnapshot?.get(typeName)
    const meta = !infer
      ? countTypeMetadata(typeName)
      : ((snapshot && !snapshot.countOnly ? snapshot : undefined) ??
        reusable(typeName) ??
        collectTypeMetadata(typeName))
    metadata.set(typeName, meta)
    if (infer && meta.nodeCount > 0) {
      inferTypeFields(sc, tc, meta, state.config.mapping ?? {})
    }
    addNodeInterfaceFields(tc)
  }
  // (the memo holds the path of every File node: free it, it is only used by the loop above)
  resetInferenceMemo()

  lastInferenceMetadata = metadata
  inferenceBaseline = { ds, epoch: getStoreEpoch(), metadata }
  clearChangedNodeTypes()
  addThirdPartySchemas(sc)

  // setFieldsOnGraphQLNodeType (only for types with nodes or declared node types)
  for (const typeName of typeNames) {
    const tc = sc.getOTC(typeName)
    const results = await apiRunnerNode("setFieldsOnGraphQLNodeType", {
      // (nodes only when a plugin reads them – lazy datastores never load all nodes otherwise)
      type: {
        name: typeName,
        get nodes() {
          return getNodesByType(typeName)
        },
      },
      traceId: "initial-setFieldsOnGraphQLNodeType",
    })
    for (const fields of results) {
      if (fields && typeof fields === "object") tc.addNestedFields(fields as any)
    }
  }

  addChildrenFields(sc, metadata)

  // field extensions + default resolveType for abstract types
  const all: any[] = []
  sc.forEach((tc) => {
    if (!all.includes(tc)) all.push(tc)
  })
  for (const tc of all) {
    // like Gatsby: interfaces implementing Node get the Node fields (declaring `id` is enough)
    if (isNodeInterface(tc)) {
      if (!tc.hasInterface("Node")) tc.addInterfaces(["Node"])
      for (const [name, type] of [
        ["id", "ID!"],
        ["parent", "Node"],
        ["children", "[Node!]!"],
        ["internal", "Internal!"],
      ] as const)
        if (!tc.hasField(name)) tc.setField(name, { type } as any)
    }
    if (tc instanceof ObjectTypeComposer || tc instanceof InterfaceTypeComposer) {
      if (tc.getTypeName() === "Query") continue
      processFieldExtensions(tc, extensions)
    }
    if (
      (tc instanceof InterfaceTypeComposer || tc instanceof UnionTypeComposer) &&
      !tc.getResolveType()
    ) {
      tc.setResolveType(nodeTypeOfValue)
    }
  }

  // root query fields
  for (const tc of all) {
    if (isNodeType(tc)) addTypeToRootQuery(sc, tc)
    else if (isNodeInterface(tc)) addTypeToRootQuery(sc, tc)
  }
  removeEmptyInputs(sc)

  await addCustomResolveFunctions(sc)
  printTypeDefinitions(sc, state.program.directory)

  // keep explicitly defined types even when unreferenced
  for (const tc of all) {
    if (
      (tc instanceof ObjectTypeComposer || tc instanceof InterfaceTypeComposer) &&
      tc.getFieldNames().length === 0
    )
      continue
    if (tc instanceof ObjectTypeComposer && tc.getTypeName() !== "Query" && tc.hasInterface("Node"))
      sc.addSchemaMustHaveType(tc)
  }

  const schema = sc.buildSchema()
  updateInlineRootsNeeded(schema)
  currentSchema = schema
  currentContext = context
  store.dispatch({ type: "SET_SCHEMA", payload: schema })
  store.dispatch({ type: "SET_SCHEMA_COMPOSER", payload: sc })
  return schema
}

/** Creates the GraphQL context passed to resolvers. */
export function createGraphQLContext(path?: string, dependencies?: QueryDependencies) {
  const customContext = currentContext ?? store.getState().schemaCustomization.context
  const nodeModel = new LocalNodeModel({ schema: getSchema, customContext }).withContext({
    path,
    dependencies,
  })
  return { ...customContext, nodeModel, path }
}
