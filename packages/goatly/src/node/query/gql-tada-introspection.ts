// Ported from gql.tada 1.11.5 (@gql.tada/internal 1.3.0: minifyIntrospectionQuery and
// preprocessIntrospection), https://github.com/0no-co/gql.tada
//
// MIT License
//
// Copyright (c) 0no.co
//
// Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
// associated documentation files (the "Software"), to deal in the Software without restriction,
// including without limitation the rights to use, copy, modify, merge, publish, distribute,
// sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all copies or
// substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT
// NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
// NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
// DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT
// OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
//
// The output is the "preprocessed" schema type that the vendored types (types/vendor/gql-tada.d.ts)
// read: update both from the same gql.tada version.
import type { IntrospectionQuery } from "../gql"

type Named = { name: string }

const nameCompare = (a: Named, b: Named) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)

function mapTypeRef(ref: any): any {
  switch (ref.kind) {
    case "NON_NULL":
    case "LIST":
      return { kind: ref.kind, ofType: mapTypeRef(ref.ofType) }
    default:
      return { kind: ref.kind, name: ref.name }
  }
}

const mapInputField = (field: any) => ({
  name: field.name,
  type: mapTypeRef(field.type),
  defaultValue: field.defaultValue || undefined,
})

const mapField = (field: any) => ({ name: field.name, type: mapTypeRef(field.type) })

const mapPossibleType = (type: any) => ({ kind: type.kind, name: type.name })

function minifyType(type: any): any {
  switch (type.kind) {
    case "SCALAR":
      return { kind: "SCALAR", name: type.name }
    case "ENUM":
      return {
        kind: "ENUM",
        name: type.name,
        enumValues: type.enumValues.map((value: any) => ({ name: value.name })),
      }
    case "INPUT_OBJECT":
      return {
        kind: "INPUT_OBJECT",
        name: type.name,
        inputFields: type.inputFields.map(mapInputField),
        isOneOf: type.isOneOf || false,
      }
    case "OBJECT":
      return {
        kind: "OBJECT",
        name: type.name,
        fields: type.fields ? type.fields.map(mapField).sort(nameCompare) : [],
      }
    case "INTERFACE":
      return {
        kind: "INTERFACE",
        name: type.name,
        fields: type.fields ? type.fields.map(mapField).sort(nameCompare) : [],
        possibleTypes: type.possibleTypes
          ? type.possibleTypes.map(mapPossibleType).sort(nameCompare)
          : [],
      }
    case "UNION":
      return {
        kind: "UNION",
        name: type.name,
        possibleTypes: type.possibleTypes
          ? type.possibleTypes.map(mapPossibleType).sort(nameCompare)
          : [],
      }
  }
}

const printName = (name: string | null | undefined) => (name ? `'${name}'` : "never")

function printTypeRef(ref: any): string {
  if (ref.kind === "NON_NULL")
    return `{ kind: 'NON_NULL'; name: never; ofType: ${printTypeRef(ref.ofType)}; }`
  if (ref.kind === "LIST")
    return `{ kind: 'LIST'; name: never; ofType: ${printTypeRef(ref.ofType)}; }`
  return `{ kind: ${printName(ref.kind)}; name: ${printName(ref.name)}; ofType: null; }`
}

const printNamedTypes = (types: Named[]) =>
  types.length ? types.map((type) => printName(type.name)).join(" | ") : "never"

function printFields(fields: any[]): string {
  let out = ""
  for (const field of fields)
    out += `${printName(field.name)}: { name: ${printName(field.name)}; type: ${printTypeRef(field.type)} }; `
  return `{ ${out}}`
}

function printType(type: any): string {
  switch (type.kind) {
    case "ENUM":
      return `{ name: ${printName(type.name)}; enumValues: ${printNamedTypes(type.enumValues)}; }`
    case "INPUT_OBJECT": {
      const fields = type.inputFields
        .map(
          (field: any) =>
            `{ name: ${printName(field.name)}; type: ${printTypeRef(field.type)}; defaultValue: ${field.defaultValue ? JSON.stringify(field.defaultValue) : "null"} }`,
        )
        .join(", ")
      return `{ kind: 'INPUT_OBJECT'; name: ${printName(type.name)}; isOneOf: ${type.isOneOf || false}; inputFields: [${fields}]; }`
    }
    case "OBJECT":
      return `{ kind: 'OBJECT'; name: ${printName(type.name)}; fields: ${printFields(type.fields)}; }`
    case "INTERFACE":
      return `{ kind: 'INTERFACE'; name: ${printName(type.name)}; fields: ${printFields(type.fields)}; possibleTypes: ${printNamedTypes(type.possibleTypes)}; }`
    case "UNION":
      return `{ kind: 'UNION'; name: ${printName(type.name)}; fields: {}; possibleTypes: ${printNamedTypes(type.possibleTypes)}; }`
    default:
      return "unknown"
  }
}

const INTROSPECTION_TYPES = new Set([
  "__Directive",
  "__DirectiveLocation",
  "__EnumValue",
  "__InputValue",
  "__Field",
  "__Type",
  "__TypeKind",
  "__Schema",
])
const KINDS = new Set(["SCALAR", "ENUM", "INPUT_OBJECT", "OBJECT", "INTERFACE", "UNION"])

/**
 * gql.tada's preprocessed schema type (TypeScript source) of an introspection result, as
 * `gql.tada generate output` writes it into a `.d.ts` file.
 */
export function preprocessIntrospection(introspection: IntrospectionQuery): string {
  const schema = introspection.__schema
  const types = (schema.types as readonly any[])
    .filter((type) => !INTROSPECTION_TYPES.has(type.name) && KINDS.has(type.kind))
    .map(minifyType)
    .sort(nameCompare)
  const typeLines = types.map((type) => `    ${printName(type.name)}: ${printType(type)};`)
  return `{
  name: never;
  query: ${printName(schema.queryType.name)};
  mutation: ${printName(schema.mutationType?.name)};
  subscription: ${printName(schema.subscriptionType?.name)};
  types: {
${typeLines.join("\n")}
};
}`
}
