import { MagicString, type SourceMap } from "magic-string"
import type { Plugin, PluginOption } from "vite"
import { REQUIRED_REDACT_FEATURES, type RedactOptions } from "./options"
import { parseSync } from "./parser"
import {
  applyRedactPatches,
  redactFileFilter,
  SOURCE_MAP_COMMENT,
  type Warn,
} from "./redact-patches"
import { REDACT_INSTALL_HINT, REDACT_SPECIFIERS } from "./specifiers"

const REACT_IMPORT_HINT = /\b(?:react|react-dom|scheduler|use-sync-external-store)\b/

/**
 * Rewrites `import … from "react"` (and react-dom, scheduler, use-sync-external-store) to the
 * `@tanstack/redact` specifiers. Used for dev SSR: Vite decides what to externalize by the import
 * specifier as written, so the module runner then loads Redact through Node – the same instance as
 * the dependencies Vite externalizes (their `react` imports go through the module hooks).
 */
export function rewriteReactImports(code: string, id: string): { code: string; map: any } | null {
  if (!REACT_IMPORT_HINT.test(code)) return null
  let module: any
  try {
    module = parseSync(id.split("?")[0]!, code, { lang: "js", sourceType: "module" }).module
  } catch {
    return null
  }
  const s = new MagicString(code)
  const rewrite = (span: { start: number; end: number } | null | undefined) => {
    if (!span) return
    const literal = code.slice(span.start, span.end)
    const quote = literal[0]
    if ((quote !== '"' && quote !== "'" && quote !== "`") || literal.at(-1) !== quote) return
    const specifier = literal.slice(1, -1)
    if (!Object.hasOwn(REDACT_SPECIFIERS, specifier)) return
    s.overwrite(span.start, span.end, JSON.stringify(REDACT_SPECIFIERS[specifier]))
  }
  for (const i of module.staticImports) rewrite(i.moduleRequest)
  for (const e of module.staticExports) for (const entry of e.entries) rewrite(entry.moduleRequest)
  for (const d of module.dynamicImports) rewrite(d.moduleRequest)
  if (!s.hasChanged()) return null
  return { code: s.toString(), map: s.generateMap({ source: id, hires: "boundary" }) }
}

/**
 * One edit of a patch (`from` at `at` → `to`), in MagicString: only the lines it changes (and in
 * them only the characters that differ), so the code it keeps keeps its mappings. Insertions attach
 * to code of the edit itself, which no other edit touches.
 */
function editAt(s: MagicString, at: number, from: string, to: string) {
  const a = from.split(/(?<=\n)/)
  const b = to.split(/(?<=\n)/)
  // longest common subsequence of the lines
  const lcs = Array.from({ length: a.length + 1 }, () => new Int32Array(b.length + 1))
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      lcs[i]![j] =
        a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!)
  const end = at + from.length
  let change: { start: number; removed: string; inserted: string } | undefined
  const flush = () => {
    if (!change) return
    const { start, removed, inserted } = change
    change = undefined
    let head = 0
    while (head < removed.length && head < inserted.length && removed[head] === inserted[head])
      head++
    let tail = 0
    while (
      tail < removed.length - head &&
      tail < inserted.length - head &&
      removed[removed.length - 1 - tail] === inserted[inserted.length - 1 - tail]
    )
      tail++
    const cut = [start + head, start + removed.length - tail] as const
    const text = inserted.slice(head, inserted.length - tail)
    if (cut[0] < cut[1]) {
      if (text) s.overwrite(cut[0], cut[1], text)
      else s.remove(cut[0], cut[1])
    } else if (text) {
      if (cut[0] === at) s.prependRight(at, text)
      else s.appendLeft(cut[0], text)
    }
  }
  let offset = at
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      flush()
      offset += a[i++]!.length
      j++
      continue
    }
    change ??= { start: offset, removed: "", inserted: "" }
    if (j < b.length && (i === a.length || lcs[i]![j + 1]! >= lcs[i + 1]![j]!))
      change.inserted += b[j++]
    else {
      change.removed += a[i]
      offset += a[i++]!.length
    }
  }
  flush()
  if (offset !== end) throw new Error("edit out of step")
}

/**
 * `patchRedactFile` for Vite, with a source map of the edits: Vite chains it to Redact's own map
 * (dist → src/*.ts), so stack traces and breakpoints in patched files point to the right lines.
 * Without one, Vite would keep Redact's map for the patched code.
 */
function patchRedactModule(
  id: string,
  code: string,
  warn?: Warn,
): { code: string; map: SourceMap | { mappings: "" } } | null {
  const patched = applyRedactPatches(id, code, warn)
  if (!patched) return null
  try {
    const s = new MagicString(code)
    for (const [from, to] of patched.edits) {
      const at = code.indexOf(from)
      if (at === -1 || code.includes(from, at + 1)) throw new Error("not one place in the original")
      editAt(s, at, from, to)
    }
    const comment = SOURCE_MAP_COMMENT.exec(code)
    if (comment) s.overwrite(comment.index, comment.index + comment[0].length, "\n")
    if (s.toString() === patched.code)
      return {
        code: patched.code,
        map: s.generateMap({ hires: true, source: id.split("?")[0], includeContent: true }),
      }
  } catch {}
  // (a map that does not fit would be worse than none: Vite drops the old one for this)
  return { code: patched.code, map: { mappings: "" } }
}

/**
 * Vite plugins that replace React with Redact.
 * - browser: Redact's own plugin (`@tanstack/redact/vite`: aliases, feature selection, keeps real
 *   React out of dependency pre-bundling)
 * - SSR bundle (build): React specifiers resolve to Redact's files, which are bundled
 * - dev SSR: React imports are rewritten to Redact's specifiers, which Vite externalizes (resolved
 *   from the site root, `resolve.dedupe`), so the module runner and the dependencies Node loads
 *   share one Redact instance
 */
export async function redactVitePlugins(options: {
  isBuild: boolean
  root: string
  config?: RedactOptions
  /** `redactFiles(root)` */
  files: Map<string, string>
  /** reports a patch that does not apply */
  warn: Warn
}): Promise<PluginOption[]> {
  let redact: typeof import("@tanstack/redact/vite").redact
  try {
    ;({ redact } = await import("@tanstack/redact/vite"))
  } catch (e) {
    throw new Error(`${REDACT_INSTALL_HINT}\n(${String(e)})`, { cause: e })
  }
  const { files, warn } = options
  const { preset, features } = options.config ?? {}
  const browser = (
    redact({
      environments: ["client"],
      resolveFrom: options.root,
      preset,
      features: { ...features, ...REQUIRED_REDACT_FEATURES },
    }) as Plugin[]
  )
    // When the site also has react@18 (or 19.0, 19.1) installed, this part rewrites Redact's browser
    // runtime to that version's element and context protocols and useId format, for elements created
    // and HTML rendered by real React. Here every
    // `react` import is Redact, and the server renders with Redact's own (React 19) protocols.
    .filter((plugin) => plugin.name !== "redact:react18")
  const isServer = (environment: { config: { consumer: string } }) =>
    environment.config.consumer === "server"
  const resolve: Plugin = {
    name: "goatly:redact-ssr",
    enforce: "pre",
    applyToEnvironment: isServer,
    resolveId: (id) => files.get(id) ?? null,
  }
  // @goatly/redact's fixes of Redact (see redact-patches.ts), in every environment
  const patches: Plugin = {
    name: "goatly:redact-patches",
    enforce: "pre",
    transform: {
      // (after redactFiles: also covers a linked Redact checkout)
      filter: { id: redactFileFilter() },
      handler: (code, id) => patchRedactModule(id, code, warn),
    },
  }
  const plugins: PluginOption[] = [patches, browser, resolve]
  if (!options.isBuild) {
    plugins.push({
      name: "goatly:redact-ssr-imports",
      enforce: "post",
      applyToEnvironment: isServer,
      transform: {
        // by content: modules of other plugins (.mdx, svg?react, …) import the JSX runtime too
        filter: { code: REACT_IMPORT_HINT },
        handler: (code, id) => (id.startsWith("\0") ? null : rewriteReactImports(code, id)),
      },
    } satisfies Plugin)
  }
  return plugins
}
