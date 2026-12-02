/**
 * A validated GraphQL document compiled for the engine (crate/src/exec.rs, `Doc::decode`): its
 * selection sets as lists of fields, inline fragments and fragment spreads, with type conditions
 * as type indexes. Field nodes and the selections whose `@skip` / `@include` use variables are
 * numbered: the engine refers to them by index (`fieldNodes`, `conds`), and JS answers with the
 * nodes (resolve infos, arguments, conditions).
 */
import {
  GraphQLIncludeDirective,
  GraphQLSkipDirective,
  Kind,
  getDirectiveValues,
  type DocumentNode,
  type FieldNode,
  type FragmentDefinitionNode,
  type OperationDefinitionNode,
  type SelectionNode,
  type SelectionSetNode,
} from "../gql"
import { EngineDoc } from "@goatly/wasm"
import type { SchemaIR } from "./schema-ir"

export interface CompiledDoc {
  doc: EngineDoc
  operation: OperationDefinitionNode
  fragments: Record<string, FragmentDefinitionNode>
  fieldNodes: FieldNode[]
  /** selections with variable @skip / @include */
  conds: SelectionNode[]
  /** groups the engine registered: id → the fields of a response key */
  groups: Map<number, unknown>
}

function usesVariables(node: unknown): boolean {
  if (!node || typeof node !== "object") return false
  if (Array.isArray(node)) return node.some(usesVariables)
  if ((node as any).kind === Kind.VARIABLE) return true
  for (const key in node) {
    if (key === "loc") continue
    if (usesVariables((node as any)[key])) return true
  }
  return false
}

/** graphql-js' shouldIncludeNode */
export function shouldInclude(node: SelectionNode, variables: Record<string, unknown>): boolean {
  const skip = getDirectiveValues(GraphQLSkipDirective, node as any, variables)
  if (skip?.if === true) return false
  const include = getDirectiveValues(GraphQLIncludeDirective, node as any, variables)
  return include?.if !== false
}

export function compileDocument(
  ir: SchemaIR,
  document: DocumentNode,
  operation: OperationDefinitionNode,
): CompiledDoc {
  const fragments: Record<string, FragmentDefinitionNode> = Object.create(null)
  for (const d of document.definitions)
    if (d.kind === Kind.FRAGMENT_DEFINITION) fragments[d.name.value] = d
  const fragNames = Object.keys(fragments)
  const fragIndex = new Map(fragNames.map((n, i) => [n, i]))
  const fieldNodes: FieldNode[] = []
  const conds: SelectionNode[] = []
  const sels: unknown[][] = []
  const typeIndex = (name: string | undefined) =>
    name === undefined ? -1 : (ir.index.get(name) ?? -1)

  /** -1: always included; undefined: never (literal conditions) */
  const condOf = (node: SelectionNode): number | undefined => {
    const directives = node.directives?.filter(
      (d) => d.name.value === "skip" || d.name.value === "include",
    )
    if (!directives?.length) return -1
    if (!usesVariables(directives)) return shouldInclude(node, {}) ? -1 : undefined
    conds.push(node)
    return conds.length - 1
  }

  const compileSet = (set: SelectionSetNode): number => {
    const at = sels.length
    const out: unknown[] = []
    sels.push(out)
    for (const s of set.selections) {
      const cond = condOf(s)
      if (cond === undefined) continue
      switch (s.kind) {
        case Kind.FIELD: {
          const node = fieldNodes.push(s) - 1
          const sub = s.selectionSet ? compileSet(s.selectionSet) : -1
          out.push([
            0,
            node,
            s.alias ? s.alias.value : s.name.value,
            s.name.value,
            sub,
            cond,
          ])
          break
        }
        case Kind.INLINE_FRAGMENT:
          out.push([1, typeIndex(s.typeCondition?.name.value), compileSet(s.selectionSet), cond])
          break
        case Kind.FRAGMENT_SPREAD:
          out.push([2, fragIndex.get(s.name.value) ?? -1, cond])
          break
      }
    }
    return at
  }

  const root = compileSet(operation.selectionSet)
  const frags = fragNames.map((n) => {
    const f = fragments[n]!
    return [typeIndex(f.typeCondition.name.value), compileSet(f.selectionSet)]
  })
  return {
    doc: new EngineDoc([root, conds.length, sels, frags]),
    operation,
    fragments,
    fieldNodes,
    conds,
    groups: new Map(),
  }
}
