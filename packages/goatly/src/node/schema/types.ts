import {
  EnumTypeComposer,
  InputTypeComposer,
  InterfaceTypeComposer,
  ObjectTypeComposer,
  ScalarTypeComposer,
  UnionTypeComposer,
  type SchemaComposer,
} from "graphql-compose"
import {
  getNamedType,
  getNullableType,
  GraphQLList,
  isEnumType,
  isScalarType,
  type GraphQLNamedType,
} from "../gql"
import { createConnectionResolvers } from "./resolvers"
import { rootFree } from "./inline-objects"
import { tagResolver } from "./resolver-kinds"

type AnyTC = ObjectTypeComposer<any, any> | InterfaceTypeComposer<any, any>

export function getPageInfo(sc: SchemaComposer<any>) {
  return sc.getOrCreateOTC("PageInfo", (tc) => {
    tc.addFields({
      currentPage: "Int!",
      hasPreviousPage: "Boolean!",
      hasNextPage: "Boolean!",
      itemCount: "Int!",
      pageCount: "Int!",
      perPage: "Int",
      totalCount: "Int!",
    })
  })
}

const OPERATOR_INPUTS: Record<string, Record<string, string>> = {
  String: {
    eq: "String",
    ne: "String",
    in: "[String]",
    nin: "[String]",
    regex: "String",
    glob: "String",
  },
  ID: { eq: "ID", ne: "ID", in: "[ID]", nin: "[ID]" },
  Int: {
    eq: "Int",
    ne: "Int",
    gt: "Int",
    gte: "Int",
    lt: "Int",
    lte: "Int",
    in: "[Int]",
    nin: "[Int]",
  },
  Float: {
    eq: "Float",
    ne: "Float",
    gt: "Float",
    gte: "Float",
    lt: "Float",
    lte: "Float",
    in: "[Float]",
    nin: "[Float]",
  },
  Boolean: { eq: "Boolean", ne: "Boolean", in: "[Boolean]", nin: "[Boolean]" },
  Date: {
    eq: "Date",
    ne: "Date",
    gt: "Date",
    gte: "Date",
    lt: "Date",
    lte: "Date",
    in: "[Date]",
    nin: "[Date]",
  },
  JSON: { eq: "JSON", ne: "JSON", in: "[JSON]", nin: "[JSON]", regex: "JSON", glob: "JSON" },
}

export function getQueryOperatorInput(
  sc: SchemaComposer<any>,
  type: GraphQLNamedType,
): InputTypeComposer<any> | undefined {
  const name = type.name
  const fields = OPERATOR_INPUTS[name]
  if (fields) return sc.getOrCreateITC(`${name}QueryOperatorInput`, (itc) => itc.addFields(fields))
  if (isEnumType(type) || isScalarType(type)) {
    return sc.getOrCreateITC(`${name}QueryOperatorInput`, (itc) =>
      itc.addFields({ eq: name, ne: name, in: `[${name}]`, nin: `[${name}]` }),
    )
  }
  return undefined
}

function isComposite(tc: unknown): tc is AnyTC {
  return tc instanceof ObjectTypeComposer || tc instanceof InterfaceTypeComposer
}

function fieldIsList(tc: AnyTC, fieldName: string): boolean {
  return getNullableType(tc.getFieldType(fieldName)) instanceof GraphQLList
}

function searchable(tc: AnyTC, fieldName: string): boolean {
  const ext = tc.getFieldExtension(fieldName, "searchable")
  return ext !== "NON_SEARCHABLE"
}

/** `${Type}FilterInput` */
export function getFilterInput(sc: SchemaComposer<any>, tc: AnyTC): InputTypeComposer<any> {
  const name = `${tc.getTypeName()}FilterInput`
  if (sc.has(name)) return sc.getITC(name)
  const itc = sc.createInputTC(name)
  sc.set(name, itc)
  const fields: Record<string, any> = {}
  for (const fieldName of tc.getFieldNames()) {
    if (!searchable(tc, fieldName)) continue
    let fieldTC: unknown
    try {
      fieldTC = tc.getFieldTC(fieldName)
    } catch {
      continue
    }
    if (fieldTC instanceof UnionTypeComposer) continue
    if (isComposite(fieldTC)) {
      const sub = getFilterInput(sc, fieldTC)
      fields[fieldName] = fieldIsList(tc, fieldName)
        ? sc.getOrCreateITC(`${fieldTC.getTypeName()}FilterListInput`, (l) =>
            l.addFields({ elemMatch: sub }),
          )
        : sub
    } else if (fieldTC instanceof ScalarTypeComposer || fieldTC instanceof EnumTypeComposer) {
      const named = getNamedType(tc.getFieldType(fieldName))
      // Like Gatsby: only the `id` field filters as String (so `$id: String!` works);
      // other ID fields keep IDQueryOperatorInput (so `remoteId: { eq: $id }` with `$id: ID!` works).
      const op =
        fieldName === "id" && named.name === "ID"
          ? getQueryOperatorInput(sc, sc.getSTC("String").getType())
          : getQueryOperatorInput(sc, named)
      if (op) fields[fieldName] = op
    }
  }
  itc.addFields(fields)
  return itc
}

function nestedInput(
  sc: SchemaComposer<any>,
  tc: AnyTC,
  postfix: string,
  leaf: () => EnumTypeComposer<any>,
): InputTypeComposer<any> {
  const name = `${tc.getTypeName()}${postfix}`
  if (sc.has(name)) return sc.getITC(name)
  const itc = sc.createInputTC(name)
  sc.set(name, itc)
  const fields: Record<string, any> = {}
  for (const fieldName of tc.getFieldNames()) {
    if (tc.getFieldExtension(fieldName, "sortable") === "NOT_SORTABLE") continue
    let fieldTC: unknown
    try {
      fieldTC = tc.getFieldTC(fieldName)
    } catch {
      continue
    }
    if (fieldTC instanceof UnionTypeComposer) continue
    if (isComposite(fieldTC)) fields[fieldName] = nestedInput(sc, fieldTC, postfix, leaf)
    else fields[fieldName] = leaf()
  }
  itc.addFields(fields)
  return itc
}

export function getSortOrderEnum(sc: SchemaComposer<any>) {
  return sc.getOrCreateETC("SortOrderEnum", (etc) =>
    etc.setFields({ ASC: { value: "ASC" }, DESC: { value: "DESC" } }),
  )
}

export function getFieldSelectorEnum(sc: SchemaComposer<any>) {
  return sc.getOrCreateETC("FieldSelectorEnum", (etc) =>
    etc.setFields({ SELECT: { value: "SELECT" } }),
  )
}

/** `${Type}SortInput` (Gatsby 5 nested sort input) */
export function getSortInput(sc: SchemaComposer<any>, tc: AnyTC) {
  return nestedInput(sc, tc, "SortInput", () => getSortOrderEnum(sc))
}

/** `${Type}FieldSelector` */
export function getFieldSelector(sc: SchemaComposer<any>, tc: AnyTC) {
  return nestedInput(sc, tc, "FieldSelector", () => getFieldSelectorEnum(sc))
}

function removeEmptyInputs(sc: SchemaComposer<any>) {
  // input types without fields are invalid GraphQL – drop them (and fields referencing them)
  let changed = true
  while (changed) {
    changed = false
    sc.forEach((type) => {
      if (!(type instanceof InputTypeComposer)) return
      for (const fieldName of type.getFieldNames()) {
        const ftc = type.getFieldTC(fieldName)
        if (ftc instanceof InputTypeComposer && ftc.getFieldNames().length === 0) {
          type.removeField(fieldName)
          changed = true
        }
      }
    })
  }
}

export function getEdge(sc: SchemaComposer<any>, tc: AnyTC) {
  return sc.getOrCreateOTC(`${tc.getTypeName()}Edge`, (edge) => {
    edge.addFields({ next: tc, node: tc.getTypeNonNull(), previous: tc })
  })
}

function createPagination(
  sc: SchemaComposer<any>,
  tc: AnyTC,
  typeName: string,
  extraFields: Record<string, any> = {},
) {
  const fieldSelector = getFieldSelector(sc, tc).getTypeNonNull()
  const resolvers = createConnectionResolvers(tc.getTypeName())
  return sc.getOrCreateOTC(typeName, (conn) => {
    conn.addFields({
      totalCount: "Int!",
      edges: getEdge(sc, tc).getTypeNonNull().getTypePlural().getTypeNonNull(),
      nodes: tc.getTypeNonNull().getTypePlural().getTypeNonNull(),
      pageInfo: getPageInfo(sc).getTypeNonNull(),
      // (they resolve the field's resolvers, which the root-node check covers on the node types)
      distinct: {
        type: "[String!]!",
        args: { field: fieldSelector },
        resolve: tagResolver(rootFree(resolvers.distinct), { k: "distinct" }),
      },
      max: {
        type: "Float",
        args: { field: fieldSelector },
        resolve: tagResolver(rootFree(resolvers.max), { k: "max" }),
      },
      min: {
        type: "Float",
        args: { field: fieldSelector },
        resolve: tagResolver(rootFree(resolvers.min), { k: "min" }),
      },
      sum: {
        type: "Float",
        args: { field: fieldSelector },
        resolve: tagResolver(rootFree(resolvers.sum), { k: "sum" }),
      },
      group: {
        type: () => getGroup(sc, tc).getTypeNonNull().getTypePlural().getTypeNonNull(),
        args: { skip: "Int", limit: "Int", field: fieldSelector },
        resolve: tagResolver(rootFree(resolvers.group), { k: "group" }),
      },
      ...extraFields,
    })
  })
}

export function getGroup(sc: SchemaComposer<any>, tc: AnyTC) {
  return createPagination(sc, tc, `${tc.getTypeName()}GroupConnection`, {
    field: "String!",
    fieldValue: "String",
  })
}

export function getConnection(sc: SchemaComposer<any>, tc: AnyTC) {
  return createPagination(sc, tc, `${tc.getTypeName()}Connection`)
}

export { removeEmptyInputs }
