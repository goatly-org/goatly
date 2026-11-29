/**
 * The plan IR: what lg-data executes for a page query (crate/README.md, "The plan IR"). little-gatsby
 * lowers its GraphQL documents to it (src/node/wasm-data/lower.ts there); this package only knows
 * its shape, and which fields of each type a set of plans reads.
 */

export interface Shape {
  nonNull: boolean
  /** [] a single value, [itemNonNull] a list */
  list: [] | [boolean]
}
export type Arg = { lit: unknown } | { var: string } | { list: Arg[] }
export type Filter =
  | { path: [string]; op: "eq" | "in"; value: Arg }
  | { link: string; list: boolean; target: string; op: "eq"; value: Arg }
export type Op =
  | { k: "typename"; name: string }
  | { k: "leaf"; field: string; scalar: string; shape: Shape }
  | { k: "date"; field: string; program: Array<string | { t: string }>; shape: Shape }
  | { k: "object"; field: string; sel: Sel; shape: Shape }
  | { k: "link"; field: string; target: string; sel: Sel; shape: Shape }
  | { k: "findOne"; type: string; id: Arg; sel: Sel; nonNull: boolean }
  | {
      k: "findMany"
      type: string
      connType: string
      filter: Filter | null
      sort: Array<{ path: [string]; desc: boolean }>
      skip: Arg | null
      limit: Arg | null
      sel: Array<[string, ConnectionSel]>
    }
export type ConnectionSel = "totalCount" | { typename: string } | { nodes: Sel }
/** the selections in response order: [response key, op] */
export type Sel = Array<[string, Op]>
export interface PlanIR {
  vars: Array<{ name: string; type: string; default?: unknown }>
  root: Sel
}

/**
 * The fields each type's plans read (lgd_init's projection: of every selection, link target,
 * filter and sort). `id` is left out: it comes from the record header.
 */
export function projectionOf(plans: ReadonlyArray<PlanIR | undefined>): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  const add = (type: string, field?: string) => {
    let s = out.get(type)
    if (!s) out.set(type, (s = new Set()))
    if (field !== undefined && field !== "id") s.add(field)
  }
  const sel = (items: Sel, type: string | undefined) => {
    for (const [, op] of items) {
      switch (op.k) {
        case "leaf":
        case "date":
          if (type) add(type, op.field)
          break
        case "object":
          if (type) add(type, op.field)
          sel(op.sel, undefined)
          break
        case "link":
          if (type) add(type, op.field)
          add(op.target)
          sel(op.sel, op.target)
          break
        case "findOne":
          add(op.type)
          sel(op.sel, op.type)
          break
        case "findMany":
          add(op.type)
          for (const s of op.sort) add(op.type, s.path[0])
          if (op.filter) {
            if ("link" in op.filter) {
              add(op.type, op.filter.link)
              add(op.filter.target)
            } else add(op.type, op.filter.path[0])
          }
          for (const [, c] of op.sel)
            if (typeof c === "object" && "nodes" in c) sel(c.nodes, op.type)
          break
      }
    }
  }
  for (const plan of plans) if (plan) sel(plan.root, undefined)
  return out
}
