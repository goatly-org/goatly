import { transformWithOxc, type Plugin } from "vite"
import { store } from "../redux"
import { isSourceFile, nodeModulesPluginDirs } from "./source-files"

const BABEL_PLUGIN_RE = /(^|[\\/])babel-plugin-styled-components([\\/]|$)/

/**
 * Options of `babel-plugin-styled-components` registered via `setBabelPlugin` (e.g. by
 * gatsby-plugin-styled-components) for `stage`. Several registrations merge their options in
 * order, like Gatsby's reducer. Without one for `stage`, another stage's apply: `setBabelPlugin`
 * without a stage registers for "develop" only.
 */
export function findStyledComponentsBabelOptions(stage: string): Record<string, any> | null {
  const stages: Record<string, { plugins?: any[] }> = store.getState().babelrc.stages
  const candidates = [stage, ...Object.keys(stages).filter((s) => s !== stage)]
  for (const s of candidates) {
    const matches = (stages[s]?.plugins ?? []).filter(
      (p) => typeof p?.name === "string" && BABEL_PLUGIN_RE.test(p.name),
    )
    if (matches.length) return Object.assign({}, ...matches.map((p) => p.options ?? {}))
  }
  return null
}

/** Maps babel-plugin-styled-components options to Oxc's built-in styled-components transform. */
export function toOxcStyledComponentsOptions(babel: Record<string, any>) {
  return {
    displayName: babel.displayName ?? true,
    fileName: babel.fileName ?? true,
    minify: babel.minify ?? true,
    pure: babel.pure ?? false,
    ...(babel.namespace ? { namespace: babel.namespace } : {}),
    ...(babel.topLevelImportPaths?.length
      ? { topLevelImportPaths: babel.topLevelImportPaths }
      : {}),
    ...(babel.meaninglessFileNames ? { meaninglessFileNames: babel.meaninglessFileNames } : {}),
    // Always deterministic component ids: without them styled-components numbers components in
    // module evaluation order, which differs between dev SSR and the browser (className mismatch).
    ssr: true,
    // Oxc keeps template literals, so this would only grow the output
    transpileTemplateLiterals: false,
  }
}

function langFor(file: string): "ts" | "tsx" | "jsx" {
  if (/\.[mc]?ts$/.test(file)) return "ts"
  if (file.endsWith(".tsx")) return "tsx"
  return "jsx"
}

/**
 * Replaces `babel-plugin-styled-components` (little-gatsby runs no Babel): adds `displayName` and a
 * stable `componentId` to every styled component, like Gatsby did. Applies to the files Gatsby ran
 * the site's Babel config on: everything outside node_modules (incl. linked workspace packages),
 * gatsby themes and the files of plugins installed from npm.
 */
export function styledComponentsPlugin(babelOptions: Record<string, any>): Plugin {
  const options = toOxcStyledComponentsOptions(babelOptions)
  const importPaths: string[] = ["styled-components", ...(options.topLevelImportPaths ?? [])]
  const pluginDirs = nodeModulesPluginDirs()
  return {
    name: "little-gatsby:styled-components",
    enforce: "pre",
    transform: {
      filter: { id: /\.(m?[jt]sx?|[mc]ts|cjs)(\?|$)/ },
      async handler(code, id) {
        const file = id.split("?")[0]!
        if (!isSourceFile(file, pluginDirs)) return null
        if (!importPaths.some((p) => code.includes(p))) return null
        const out = await transformWithOxc(code, file, {
          lang: langFor(file),
          jsx: "preserve",
          sourcemap: true,
          plugins: { styledComponents: options },
        } as any)
        return { code: out.code, map: out.map }
      },
    },
  }
}
