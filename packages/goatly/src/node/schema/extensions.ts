import path from "node:path"
import { getNamedType, getNullableType, isListType, type GraphQLFieldResolver } from "../gql"
import type { ObjectTypeComposer, SchemaComposer, InterfaceTypeComposer } from "graphql-compose"
import { formatDate } from "./date"
import { getValueAt } from "./query-engine"
import { slash } from "../utils/paths"
import { reporter } from "../reporter"
import {
  isRootFree,
  looksUpSourceRoot,
  ownField,
  rootFree,
  sharedArgsIf,
  sourceRoot,
  syncVariantOf,
  withSyncVariant,
} from "./inline-objects"

/** Gatsby's default field resolver – supports `info.from` / `info.fromNode` set by `@proxy`. */
export const defaultFieldResolver: GraphQLFieldResolver<any, any> = function defaultFieldResolver(
  source,
  _args,
  context,
  info: any,
) {
  if (!source || typeof source !== "object") return null
  if (info.from) {
    if (info.fromNode) {
      const node = context?.nodeModel?.findRootNodeAncestor(source)
      if (!node) return null
      return getValueAt(node, info.from)
    }
    return getValueAt(source, info.from)
  }
  return source[info.fieldName]
}

const withFrom = (info: any, options: any) => ({
  ...info,
  from: options.from || info.from,
  fromNode: options.from ? options.fromNode : info.fromNode,
})

function createSelector(by: string, value: unknown): Record<string, any> {
  const parts = by.split(".")
  let filter: any = value
  for (let i = parts.length - 1; i >= 0; i--) filter = { [parts[i]!]: filter }
  return filter
}

/** what a resolver returns: a value or a promise of one (graphql-js' `isPromise`) */
function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  // (primitives first: no `then` lookup on their prototype)
  return (
    ((typeof value === "object" && value !== null) || typeof value === "function") &&
    typeof (value as any).then === "function"
  )
}

export function linkResolver(
  options: { by?: string; from?: string; fromNode?: boolean; type?: any },
  fieldConfig: any,
) {
  const by = options.by ?? "id"
  const linked = (fieldValue: any, context: any, info: any): any => {
    if (fieldValue == null) return null
    const returnType = getNullableType(options.type || info.returnType)
    const type = typeof returnType === "string" ? returnType : getNamedType(returnType as any)
    // (the nodes are the field's value – unless another resolver wraps this one, see
    // HandedOut.completion)
    const result = () => info.parentType.getFields()[info.fieldName]?.resolve === resolveLink
    if (by === "id") {
      if (Array.isArray(fieldValue))
        return context.nodeModel.getNodesByIds({ ids: fieldValue, type }, undefined, result)
      return context.nodeModel.getNodeById({ id: fieldValue, type }, undefined, result)
    }
    return linkedBy(fieldValue, returnType, type, context, result)
  }
  const linkedBy = async (
    fieldValue: any,
    returnType: any,
    type: any,
    context: any,
    result: () => boolean,
  ) => {
    if (Array.isArray(fieldValue) && fieldValue.length === 0) return fieldValue
    const isList = typeof returnType !== "string" && isListType(returnType)
    if (isList || Array.isArray(fieldValue)) {
      const values = ([] as unknown[]).concat(fieldValue)
      const { entries } = await context.nodeModel.findAll(
        { type, query: { filter: createSelector(by, { in: values }) } },
        undefined,
        result,
      )
      // preserve the order of the linked values: the nodes with each value, in result order
      const byValue = new Map<unknown, any[]>()
      for (const n of entries as any[]) {
        const nv = getValueAt(n, by)
        // (=== for single values: NaN matches no value)
        if (!Array.isArray(nv) && nv !== nv) continue
        for (const x of Array.isArray(nv) ? new Set(nv) : [nv]) {
          let list = byValue.get(x)
          if (!list) byValue.set(x, (list = []))
          list.push(n)
        }
      }
      return values.flatMap((v) => byValue.get(v) ?? [])
    }
    return context.nodeModel.findOne(
      { type, query: { filter: createSelector(by, { eq: fieldValue }) } },
      undefined,
      result,
    )
  }
  // (as Gatsby's: a promise, read with the field value's withFrom info)
  const resolveLink = async function resolveLink(source: any, args: any, context: any, info: any) {
    const resolver = fieldConfig.resolve || defaultFieldResolver
    return linked(await resolver(source, args, context, withFrom(info, options)), context, info)
  }
  // (without `from` and a resolver of its own, the default resolver reads the same of info
  // without withFrom's copy)
  const inner = syncVariantOf(fieldConfig.resolve)
  const copyInfo = !!options.from || !!inner
  withSyncVariant(
    resolveLink,
    function resolveLinkSync(source: any, args: any, context: any, info: any) {
      const fieldValue = (inner || defaultFieldResolver)(
        source,
        args,
        context,
        copyInfo ? withFrom(info, options) : info,
      )
      return isPromiseLike(fieldValue)
        ? Promise.resolve(fieldValue).then((value) => linked(value, context, info))
        : linked(fieldValue, context, info)
    },
  )
  sharedArgsIf(resolveLink, fieldConfig.resolve)
  // (a root node lookup only with `fromNode`, or in the field's own resolver)
  if (!options.from && !fieldConfig.resolve) ownField(resolveLink)
  return builtInIf(resolveLink, fieldConfig, !!(options.from && options.fromNode))
}

/**
 * Marks a wrapping resolver by what it (`looksUp`: the root node of its source, e.g. with
 * `fromNode`) and the resolver it calls (none: the default one) look up: nothing (`rootFree`), or
 * the root of their source and nothing else (`sourceRoot`). Not marked: it calls a resolver of a
 * plugin, which may look up anything.
 */
function builtInIf<F extends Function>(resolve: F, fieldConfig: any, looksUp = false): F {
  const inner = fieldConfig.resolve
  if (isRootFree(inner)) return looksUp ? sourceRoot(resolve) : rootFree(resolve)
  return looksUpSourceRoot(inner) ? sourceRoot(resolve) : resolve
}

export function fileByPathResolver(
  options: { from?: string; fromNode?: boolean },
  fieldConfig: any,
) {
  const resolveFileByPath = async function resolveFileByPath(
    source: any,
    args: any,
    context: any,
    info: any,
  ) {
    const resolver = fieldConfig.resolve || defaultFieldResolver
    const fieldValue = await resolver(source, args, context, withFrom(info, options))
    if (fieldValue == null) return null
    const findLinkedFileNode = async (relativePath: string) => {
      if (typeof relativePath !== "string") return null
      const fileNode = context.nodeModel.findRootNodeAncestor(
        source,
        (node: any) => node.internal?.type === "File",
      )
      if (!fileNode) return null
      const absolutePath = slash(path.join(fileNode.dir, relativePath))
      return context.nodeModel.findOne({
        type: "File",
        query: { filter: { absolutePath: { eq: absolutePath } } },
      })
    }
    const resolve = (value: any): any =>
      Array.isArray(value) ? Promise.all(value.map(resolve)) : findLinkedFileNode(value)
    return resolve(fieldValue)
  }
  // (the root node of its source: the file the field's node comes from)
  return builtInIf(resolveFileByPath, fieldConfig, true)
}

function dateResolver(options: any, prevFieldConfig: any) {
  const { locale, formatString, fromNow, difference } = options
  const format = (date: unknown, args: any) => (date == null ? null : formatDate(date, args ?? {}))
  // (as Gatsby's: a promise, read with the field value's withFrom info)
  const resolve: any = async function resolveDate(source: any, args: any, context: any, info: any) {
    const resolver = prevFieldConfig.resolve || defaultFieldResolver
    return format(await resolver(source, args, context, withFrom(info, options)), args)
  }
  // (without `from` and a resolver of its own, the default resolver reads the same of info
  // without withFrom's copy)
  const inner = syncVariantOf(prevFieldConfig.resolve)
  const copyInfo = !!options.from || !!inner
  withSyncVariant(
    resolve,
    function resolveDateSync(source: any, args: any, context: any, info: any) {
      const date = (inner || defaultFieldResolver)(
        source,
        args,
        context,
        copyInfo ? withFrom(info, options) : info,
      )
      return isPromiseLike(date)
        ? Promise.resolve(date).then((value) => format(value, args))
        : format(date, args)
    },
  )
  sharedArgsIf(resolve, prevFieldConfig.resolve)
  // Without formatting arguments the resolver returns the raw value -> no need to resolve for filter/sort
  if (!prevFieldConfig.resolve && !formatString && !fromNow && !difference && !options.from)
    resolve.__goatlyPassthrough = true
  builtInIf(resolve, prevFieldConfig, !!(options.from && options.fromNode))
  if (!options.from && !prevFieldConfig.resolve) ownField(resolve)
  return {
    args: {
      ...prevFieldConfig.args,
      formatString: {
        type: "String",
        description:
          'Format the date using Moment.js\' date tokens, e.g. `date(formatString: "YYYY MMMM DD")`. See https://momentjs.com/docs/#/displaying/format/ for documentation for different tokens.',
        defaultValue: formatString,
      },
      fromNow: {
        type: "Boolean",
        description: "Returns a string generated with Moment.js' `fromNow` function",
        defaultValue: fromNow,
      },
      difference: {
        type: "String",
        description: "Returns the difference between this date and the current time.",
        defaultValue: difference,
      },
      locale: {
        type: "String",
        description: "Configures the locale Moment.js will use to format the date.",
        defaultValue: locale,
      },
    },
    resolve,
  }
}

export interface FieldExtension {
  name: string
  description?: string
  args?: Record<string, any>
  extend?: (options: any, prevFieldConfig: any) => Record<string, any>
}

export const builtInFieldExtensions: Record<string, FieldExtension> = {
  dateformat: {
    name: "dateformat",
    description: "Add date formatting options.",
    args: { formatString: "String", locale: "String", fromNow: "Boolean", difference: "String" },
    extend(args = {}, fieldConfig) {
      return dateResolver(args, fieldConfig)
    },
  },
  link: {
    name: "link",
    description: "Link to node by foreign-key relation.",
    args: { by: { type: "String!", defaultValue: "id" }, from: "String", on: "String" },
    extend(args = {}, fieldConfig) {
      return { resolve: linkResolver({ ...args, type: args.on }, fieldConfig) }
    },
  },
  fileByRelativePath: {
    name: "fileByRelativePath",
    description: "Link to File node by relative path.",
    args: { from: "String" },
    extend(args = {}, fieldConfig) {
      return { resolve: fileByPathResolver(args, fieldConfig) }
    },
  },
  proxy: {
    name: "proxy",
    description: "Proxy resolver from another field.",
    args: { from: "String!", fromNode: { type: "Boolean!", defaultValue: false } },
    extend(options = {}, fieldConfig) {
      const resolve = (source: any, args: any, context: any, info: any) => {
        const resolver = fieldConfig.resolve || defaultFieldResolver
        return resolver(source, args, context, {
          ...info,
          from: options.from,
          fromNode: options.fromNode,
        })
      }
      sharedArgsIf(resolve, fieldConfig.resolve)
      return { resolve: builtInIf(resolve, fieldConfig, !!options.fromNode) }
    },
  },
}

/** Type-level directives (no extend function). */
export const typeExtensionDirectiveSDL = `
directive @infer on OBJECT
directive @dontInfer on OBJECT
directive @mimeTypes(types: [String!]! = []) on OBJECT
directive @childOf(types: [String!]! = [], mimeTypes: [String!]! = [], many: Boolean! = false) on OBJECT
directive @nodeInterface on INTERFACE
`

const INTERNAL_EXTENSION_NAMES = new Set([
  "createdFrom",
  "default",
  "directives",
  "infer",
  "plugin",
  "dontInfer",
  "mimeTypes",
  "childOf",
  "nodeInterface",
  "deprecated",
])

function argToSDL(name: string, config: any): string {
  const type = typeof config === "string" ? config : config.type
  const def =
    typeof config === "object" && config.defaultValue !== undefined
      ? ` = ${JSON.stringify(config.defaultValue)}`
      : ""
  return `${name}: ${type}${def}`
}

export function registerFieldExtensionDirectives(
  sc: SchemaComposer<any>,
  extensions: Record<string, FieldExtension>,
) {
  sc.addTypeDefs(typeExtensionDirectiveSDL)
  for (const [name, ext] of Object.entries(extensions)) {
    if (sc.hasDirective(name)) continue
    const args = Object.entries(ext.args ?? {}).map(([n, c]) => argToSDL(n, c))
    try {
      sc.addTypeDefs(
        `directive @${name}${args.length ? `(${args.join(", ")})` : ""} on FIELD_DEFINITION`,
      )
    } catch (e) {
      reporter.error({ context: { sourceMessage: `Invalid field extension "${name}"` }, error: e })
    }
  }
}

/**
 * Applies field extensions (from SDL directives or `extensions` in type builders) to all fields of a type.
 */
export function processFieldExtensions(
  tc: ObjectTypeComposer<any, any> | InterfaceTypeComposer<any, any>,
  extensions: Record<string, FieldExtension>,
) {
  for (const fieldName of tc.getFieldNames()) {
    const fieldExtensions: Record<string, any> = { ...tc.getFieldExtensions(fieldName) }
    for (const directive of tc.getFieldDirectives(fieldName)) {
      if (directive.name === "deprecated") continue
      fieldExtensions[directive.name] = directive.args ?? {}
    }
    const names = Object.keys(fieldExtensions)
      .filter((n) => !INTERNAL_EXTENSION_NAMES.has(n))
      .sort((a) => (a === "proxy" ? -1 : 0))
    for (const name of names) {
      const ext = extensions[name]
      if (!ext) continue
      if (typeof ext.extend === "function") {
        const options = {
          ...defaultsFor(ext),
          ...(fieldExtensions[name] === true ? {} : fieldExtensions[name]),
        }
        const prevFieldConfig = tc.getFieldConfig(fieldName)
        try {
          tc.extendField(fieldName, ext.extend(options, prevFieldConfig) as any)
        } catch (e) {
          reporter.error({
            context: {
              sourceMessage: `Error applying field extension "@${name}" on ${tc.getTypeName()}.${fieldName}`,
            },
            error: e,
          })
        }
      }
    }
    // remove processed directives so the printed schema stays clean
    const remaining = tc
      .getFieldDirectives(fieldName)
      .filter((d) => !extensions[d.name] || d.name === "deprecated")
    tc.setFieldDirectives(fieldName, remaining)
  }
}

function defaultsFor(ext: FieldExtension): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [name, config] of Object.entries(ext.args ?? {})) {
    if (config && typeof config === "object" && "defaultValue" in config)
      out[name] = config.defaultValue
  }
  return out
}
