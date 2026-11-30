import { createHash } from "node:crypto"
import path from "node:path"
import { MagicString } from "magic-string"
import type { Plugin } from "vite"
import { store } from "../redux"
import { parseSync } from "../utils/parser"
import { slash } from "../utils/paths"
import { isSourceFile, nodeModulesPluginDirs } from "./source-files"

/**
 * `@emotion/babel-plugin` and `@emotion/babel-preset-css-prop`, as `setBabelPlugin` or
 * `setBabelPreset` register them (gatsby-plugin-emotion passes `require.resolve()` paths, so the
 * name is a file inside the package; a bare package name matches too).
 */
const EMOTION_BABEL_RE = /(^|[\\/])@emotion[\\/]babel-(plugin|preset-css-prop)([\\/]|$)/

/**
 * Options of the emotion Babel plugin or preset that a plugin registered for `stage` (e.g.
 * gatsby-plugin-emotion in onCreateBabelConfig), merged in order, or null without one. Without a
 * registration for `stage`, another stage's apply, like for babel-plugin-styled-components.
 */
export function findEmotionBabelOptions(stage: string): Record<string, any> | null {
  const stages: Record<string, { plugins?: any[]; presets?: any[] }> =
    store.getState().babelrc.stages
  const candidates = [stage, ...Object.keys(stages).filter((s) => s !== stage)]
  for (const s of candidates) {
    const matches = [...(stages[s]?.plugins ?? []), ...(stages[s]?.presets ?? [])].filter(
      (p) => typeof p?.name === "string" && EMOTION_BABEL_RE.test(p.name),
    )
    if (matches.length) return Object.assign({}, ...matches.map((p) => p.options ?? {}))
  }
  return null
}

/**
 * The JSX transform of the site: its `jsxRuntime` and `jsxImportSource`, except that emotion's
 * Babel plugin or preset (gatsby-plugin-emotion) makes "@emotion/react" the import source when the
 * site sets none or uses the classic runtime. In Gatsby, gatsby-plugin-emotion makes the `css` prop work in every file: with
 * the classic runtime (Gatsby's default) through `@emotion/babel-preset-css-prop`, which compiles
 * JSX to `@emotion/react`'s `jsx`, and with the automatic runtime through the site's
 * `jsxImportSource: "@emotion/react"`, which its README asks for. goatly runs no Babel and its
 * default runtime is the automatic one, so emotion's JSX runtime takes the preset's place: it
 * renders elements without a `css` prop like React's own. A site with the classic runtime gets the
 * automatic one with emotion's runtime too, as the preset compiled every element to emotion's
 * `jsx` anyway (files keep their `import React`, which is then unused).
 */
export function siteJsxOptions(
  config: { jsxRuntime?: "automatic" | "classic"; jsxImportSource?: string },
  emotionBabel: Record<string, any> | null,
): { jsxRuntime: "automatic" | "classic"; jsxImportSource?: string } {
  // (the classic runtime has no import source: Gatsby ignores a `jsxImportSource` with it)
  if (emotionBabel && (!config.jsxImportSource || config.jsxRuntime === "classic"))
    return { jsxRuntime: "automatic", jsxImportSource: "@emotion/react" }
  return { jsxRuntime: config.jsxRuntime ?? "automatic", jsxImportSource: config.jsxImportSource }
}

function langFor(file: string): "ts" | "tsx" | "jsx" {
  if (/\.[mc]?ts$/.test(file)) return "ts"
  if (file.endsWith(".tsx")) return "tsx"
  return "jsx"
}

/** emotion's styled packages, whose default export is `styled` */
const STYLED_SOURCES = new Set(["@emotion/styled", "@emotion/styled/base", "@emotion/styled/macro"])

/** the characters @emotion/babel-plugin replaces with "-" in label parts, each on its own */
const INVALID_CLASS_NAME_CHARS = /[!"#$%&'()*+,./:;<=>?@[\]^`|}~{]/g

/**
 * `[local]`, `[filename]` and `[dirname]` of @emotion/babel-plugin's `labelFormat` (placeholders in
 * any case, an empty format is `[local]`), each part cleaned of characters that can't be in a class
 * name, exactly like the plugin's `getLabel`, so labels (and class names) are the ones Gatsby gave
 */
function formatLabel(format: string, local: string, file: string): string {
  const clean = (part: string) => part.trim().replace(INVALID_CLASS_NAME_CHARS, "-")
  if (!format) return clean(local)
  const parsed = path.parse(file)
  const dirname = path.basename(parsed.dir)
  return format
    .replace(/\[local\]/gi, clean(local))
    .replace(/\[filename\]/gi, clean(parsed.name === "index" ? dirname : parsed.name))
    .replace(/\[dirname\]/gi, clean(dirname))
}

/** the variable a styled component is assigned to (`const Title = styled.h1`...), for its label */
function assignedName(parents: any[]): string | undefined {
  for (let i = parents.length - 1; i >= 0; i--) {
    const node = parents[i]
    if (node.type === "VariableDeclarator")
      return node.id?.type === "Identifier" ? node.id.name : undefined
    if (node.type === "AssignmentExpression" || node.type === "Property")
      return node.left?.type === "Identifier"
        ? node.left.name
        : node.key?.type === "Identifier"
          ? node.key.name
          : undefined
    if (/Statement|Declaration|Function/.test(node.type)) return undefined
  }
  return undefined
}

/**
 * Gives emotion's styled components what @emotion/babel-plugin gives them: a `target` class, which
 * makes component selectors work (`${Card} { ... }` inside another styled component's styles; without
 * the class the selector is `.undefined` in production builds, and emotion throws in develop), and a
 * `label` per its `autoLabel` option (default "dev-only"), the variable name in the class names.
 * `styled.div` becomes `styled("div", { target })` and `styled(Component, options)` becomes
 * `styled(Component, { target, ...options })` (options the site passes win). Targets are derived
 * from the file's path below the site's directory and the component's position, so the browser and
 * the SSR bundle (and every build) give the same class to the same component.
 */
export function transformEmotionStyled(
  code: string,
  file: string,
  options: { root: string; label: boolean; labelFormat: string },
) {
  let program: any
  try {
    program = parseSync(file, code, { lang: langFor(file) }).program
  } catch {
    return null
  }
  const locals = new Set<string>()
  for (const node of program.body)
    if (node.type === "ImportDeclaration" && STYLED_SOURCES.has(node.source.value))
      for (const spec of node.specifiers)
        if (
          spec.type === "ImportDefaultSpecifier" ||
          (spec.type === "ImportSpecifier" &&
            (spec.imported.name ?? spec.imported.value) === "default")
        )
          locals.add(spec.local.name)
  if (!locals.size) return null

  const hash = createHash("sha1")
    .update(slash(path.relative(options.root, file)))
    .digest("hex")
    .slice(0, 6)
  const s = new MagicString(code)
  let index = 0
  const parents: any[] = []
  const optionsFor = () => {
    const props = [`target: ${JSON.stringify(`e${hash}${(index++).toString(36)}`)}`]
    const local = options.label ? assignedName(parents) : undefined
    if (local) props.push(`label: ${JSON.stringify(formatLabel(options.labelFormat, local, file))}`)
    return props.join(", ")
  }
  const isStyled = (node: any) => node?.type === "Identifier" && locals.has(node.name)
  const visit = (node: any) => {
    if (!node || typeof node !== "object") return
    if (Array.isArray(node)) {
      for (const child of node) visit(child)
      return
    }
    if (typeof node.type !== "string") return
    if (node.type === "MemberExpression" && !node.computed && isStyled(node.object)) {
      // styled.div → styled("div", { target })
      const tag = node.property.name
      s.overwrite(
        node.start,
        node.end,
        `${node.object.name}(${JSON.stringify(tag)}, { ${optionsFor()} })`,
      )
      return
    }
    if (node.type === "CallExpression" && isStyled(node.callee) && node.arguments.length >= 1) {
      // styled(Component) / styled(Component, options)
      const [component, userOptions] = node.arguments
      // (first: the component can be a styled component itself, `styled(styled.div)`)
      parents.push(node)
      visit(node.arguments)
      parents.pop()
      if (component.type === "SpreadElement" || userOptions?.type === "SpreadElement") return
      const props = optionsFor()
      if (!userOptions) s.appendLeft(component.end, `, { ${props} }`)
      else {
        s.prependRight(userOptions.start, `{ ${props}, ...(`)
        s.appendLeft(userOptions.end, `) }`)
      }
      return
    }
    parents.push(node)
    for (const key in node) {
      if (key === "type" || key === "start" || key === "end") continue
      const value = node[key]
      if (value && typeof value === "object") visit(value)
    }
    parents.pop()
  }
  visit(program)
  if (index === 0) return null
  return { code: s.toString(), map: s.generateMap({ hires: "boundary", source: file }) }
}

/**
 * Replaces @emotion/babel-plugin's styled transform (goatly runs no Babel), see
 * `transformEmotionStyled`. Applies to the files Gatsby ran the site's Babel config on, like the
 * styled-components transform: the site's own files, gatsby themes and the files of plugins
 * installed from npm.
 */
export function emotionPlugin(babelOptions: Record<string, any>, isBuild: boolean): Plugin {
  // (emotion 10's boolean form: true is "always", false "never")
  const autoLabel =
    babelOptions.autoLabel === true
      ? "always"
      : babelOptions.autoLabel === false
        ? "never"
        : (babelOptions.autoLabel ?? "dev-only")
  const label = autoLabel === "always" || (autoLabel === "dev-only" && !isBuild)
  const labelFormat =
    typeof babelOptions.labelFormat === "string" ? babelOptions.labelFormat : "[local]"
  const pluginDirs = nodeModulesPluginDirs()
  const root = store.getState().program.directory
  return {
    name: "goatly:emotion",
    enforce: "pre",
    transform: {
      filter: { id: /\.(m?[jt]sx?|[mc]ts|cjs)(\?|$)/, code: "@emotion/styled" },
      handler(code, id) {
        const file = id.split("?")[0]!
        if (!isSourceFile(file, pluginDirs)) return null
        return transformEmotionStyled(code, file, { root, label, labelFormat })
      },
    },
  }
}
