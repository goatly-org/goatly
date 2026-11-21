import { createRequire } from "node:module"
import type { ParseResult, ParserOptions, VisitorObject } from "vite"

type RolldownUtils = {
  parseSync(filename: string, sourceText: string, options?: ParserOptions | null): ParseResult
}

let utils: RolldownUtils | undefined

/**
 * Parses JS/TS with oxc's parser as compiled into rolldown (`rolldown/utils`, the parser the
 * oxc-parser package publishes), taken from the rolldown that Vite runs: a process then loads one
 * rolldown native binding and no parser binding of its own. It is resolved from Vite's location
 * without importing vite (query workers parse plugin API files and never load vite), on first use;
 * `require()` loads that ES module synchronously (Node.js since 22.12, Bun).
 */
export function parseSync(filename: string, sourceText: string, options?: ParserOptions) {
  utils ??= createRequire(createRequire(import.meta.url).resolve("vite/package.json"))(
    "rolldown/utils",
  ) as RolldownUtils
  return utils.parseSync(filename, sourceText, options)
}

/**
 * Walks an AST depth-first: calls `visitor[node.type]` before a node's children and
 * `visitor[`${node.type}:exit`]` after them (as oxc's `Visitor`, which rolldown marks experimental).
 */
export function walk(node: object, visitor: VisitorObject): void {
  if (Array.isArray(node)) {
    for (const child of node) if (child !== null) walk(child, visitor)
    return
  }
  const type = (node as { type?: unknown }).type
  const callbacks = visitor as Record<string, ((node: any) => void) | undefined>
  if (typeof type === "string") callbacks[type]?.(node)
  for (const key in node) {
    const value = (node as Record<string, unknown>)[key]
    if (value !== null && typeof value === "object") walk(value, visitor)
  }
  if (typeof type === "string") callbacks[`${type}:exit`]?.(node)
}
