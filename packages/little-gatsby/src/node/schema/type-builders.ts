/** `schema.buildObjectType` & friends, passed to every Node API as `schema`. */
export const buildObjectType = (config: any) => ({ kind: "OBJECT" as const, config })
export const buildUnionType = (config: any) => ({ kind: "UNION" as const, config })
export const buildInterfaceType = (config: any) => ({ kind: "INTERFACE" as const, config })
export const buildInputObjectType = (config: any) => ({ kind: "INPUT_OBJECT" as const, config })
export const buildEnumType = (config: any) => ({ kind: "ENUM" as const, config })
export const buildScalarType = (config: any) => ({ kind: "SCALAR" as const, config })

export const typeBuilders = {
  buildObjectType,
  buildUnionType,
  buildInterfaceType,
  buildInputObjectType,
  buildEnumType,
  buildScalarType,
}

export function isGatsbyType(value: unknown): value is { kind: string; config: any } {
  return (
    !!value &&
    typeof value === "object" &&
    typeof (value as any).kind === "string" &&
    "config" in (value as any) &&
    ["OBJECT", "UNION", "INTERFACE", "INPUT_OBJECT", "ENUM", "SCALAR"].includes((value as any).kind)
  )
}
