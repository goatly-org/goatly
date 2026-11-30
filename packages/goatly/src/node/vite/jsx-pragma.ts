import { MagicString } from "magic-string"
import type { Plugin } from "vite"
import { parseSync } from "../utils/parser"
import { isSourceFile, nodeModulesPluginDirs } from "./source-files"

/** a `@jsx` pragma (`@jsx jsx`), not `@jsxImportSource`, `@jsxRuntime` or `@jsxFrag` */
const JSX_PRAGMA_RE = /@jsx\s+[A-Za-z_$]/
const JSX_RUNTIME_RE = /@jsxRuntime\s/

function langFor(file: string): "ts" | "tsx" | "jsx" {
  if (/\.[mc]?ts$/.test(file)) return "ts"
  if (file.endsWith(".tsx")) return "tsx"
  return "jsx"
}

/**
 * Whether a comment of `code` sets a classic `@jsx` pragma, and none chooses a runtime with
 * `@jsxRuntime`. Only comments count (the parser's), not the same text in a string.
 */
export function hasClassicJsxPragma(code: string, file = "file.jsx"): boolean {
  if (!JSX_PRAGMA_RE.test(code)) return false
  let comments: { value: string }[]
  try {
    comments = parseSync(file, code, { lang: langFor(file) }).comments
  } catch {
    return false
  }
  return (
    comments.some((c) => JSX_PRAGMA_RE.test(c.value)) &&
    !comments.some((c) => JSX_RUNTIME_RE.test(c.value))
  )
}

/**
 * Files with a `/** @jsx jsx *\/` pragma use the classic JSX runtime, as they do in Gatsby, whose
 * default runtime is the classic one. theme-ui's and emotion's older docs (and many sites and
 * themes built on them) compile the `sx` and `css` props this way, with `import { jsx } from
 * "theme-ui"`. goatly's default runtime is the automatic one, where Oxc ignores the pragma: the
 * props would end up in the HTML as `sx="[object Object]"`. So such files get a
 * `@jsxRuntime classic` pragma in front, which makes Oxc use the classic runtime with the file's
 * pragma (and `@jsxFrag`, if it sets one) for that file only. Only needed when the site's runtime is
 * the automatic one: the classic runtime honours `@jsx` already.
 */
export function jsxPragmaPlugin(): Plugin {
  const pluginDirs = nodeModulesPluginDirs()
  return {
    name: "goatly:jsx-pragma",
    enforce: "pre",
    transform: {
      filter: { id: /\.(m?[jt]sx?|[mc]ts|cjs)(\?|$)/, code: "@jsx" },
      handler(code, id) {
        const file = id.split("?")[0]!
        if (!isSourceFile(file, pluginDirs) || !hasClassicJsxPragma(code, file)) return null
        const s = new MagicString(code)
        // after a hashbang, which must stay the first line
        const hashbang = code.startsWith("#!") ? code.indexOf("\n") + 1 || code.length : 0
        if (hashbang) s.appendLeft(hashbang, "\n/** @jsxRuntime classic */\n")
        else s.prepend("/** @jsxRuntime classic */\n")
        return { code: s.toString(), map: s.generateMap({ hires: "boundary", source: file }) }
      },
    },
  }
}
