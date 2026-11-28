import { createRequire } from "node:module"
import type { ParseResult, ParserOptions } from "vite"

type RolldownUtils = {
  parseSync(filename: string, sourceText: string, options?: ParserOptions | null): ParseResult
}

let utils: RolldownUtils | undefined

/**
 * Parses JS/TS with oxc's parser as compiled into rolldown (`rolldown/utils`), taken from the
 * rolldown that little-gatsby's Vite runs – as little-gatsby does itself (its utils/parser.ts): a
 * process then loads one rolldown native binding and no parser binding of its own. Vite is resolved
 * from little-gatsby (its dependency, not ours), else from this package (e.g. a linked checkout).
 */
export function parseSync(filename: string, sourceText: string, options?: ParserOptions) {
  if (!utils) {
    const own = createRequire(import.meta.url)
    let vitePackage: string
    try {
      vitePackage = createRequire(own.resolve("little-gatsby/package.json")).resolve(
        "vite/package.json",
      )
    } catch {
      vitePackage = own.resolve("vite/package.json")
    }
    utils = createRequire(vitePackage)("rolldown/utils") as RolldownUtils
  }
  return utils.parseSync(filename, sourceText, options)
}
