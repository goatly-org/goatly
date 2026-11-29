import { createRequire } from "node:module"
import { isBun } from "./runtime"

/** The parts of rolldown's `ResolverFactory` (oxc-resolver) used here */
interface ResolveResult {
  path?: string
  error?: string
  builtin?: { resolved: string }
}
interface Resolver {
  sync(directory: string, request: string): ResolveResult
  cloneWithOptions(options: ResolverOptions): Resolver
}
interface ResolverOptions {
  conditionNames: string[]
  extensions: string[]
  builtinModules: boolean
}
type ResolverFactory = new (options: ResolverOptions) => Resolver

/** How the resolved module is loaded: by `import` or by `require` (the export conditions differ) */
export type ResolveKind = "import" | "require"

const EXTENSIONS = [".js", ".json", ".node"]

let resolvers: Record<ResolveKind, Resolver> | undefined

/**
 * oxc-resolver as compiled into rolldown (`rolldown/experimental`), taken from the rolldown that
 * Vite runs, like the parser (see parser.ts): no native binding of its own. Created on first use.
 * Both resolvers share one cache.
 */
function getResolvers(): Record<ResolveKind, Resolver> {
  if (resolvers) return resolvers
  const { ResolverFactory } = createRequire(
    createRequire(import.meta.url).resolve("vite/package.json"),
  )("rolldown/experimental") as { ResolverFactory: ResolverFactory }
  // the conditions Node.js (and Bun) match; "default" always matches
  const runtime = isBun ? ["bun", "node"] : ["node"]
  const options = (kind: ResolveKind): ResolverOptions => ({
    conditionNames: [...runtime, kind, "module-sync"],
    extensions: EXTENSIONS,
    builtinModules: true,
  })
  const importResolver = new ResolverFactory(options("import"))
  resolvers = {
    import: importResolver,
    require: importResolver.cloneWithOptions(options("require")),
  }
  return resolvers
}

/**
 * Resolves `specifier` from the directory `fromDir` to a file (its real path), as `import` (the
 * default) or `require` there would, with the package "exports" and "imports" conditions of the
 * runtime. Throws if it cannot be resolved, or if it is a built-in module.
 */
export function resolveModule(
  specifier: string,
  fromDir: string,
  kind: ResolveKind = "import",
): string {
  const result = getResolvers()[kind].sync(fromDir, specifier)
  if (result.path) return result.path
  if (result.builtin)
    throw new Error(`"${specifier}" is the built-in module ${result.builtin.resolved}, not a file`)
  const error = new Error(
    `Cannot resolve "${specifier}" from ${fromDir}${result.error ? `: ${result.error}` : ""}`,
  )
  ;(error as NodeJS.ErrnoException).code = "MODULE_NOT_FOUND"
  throw error
}
