import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { MagicString } from "magic-string"
import type { Plugin } from "vite"
import { apiRunnerNode } from "../api-runner"
import { store } from "../redux"
import { slash } from "../utils/paths"
import { isSourceFile, nodeModulesPluginDirs } from "./source-files"

const BABEL_PLUGIN_RE = /(^|[\\/])babel-plugin-parse-static-images(\.js)?$/

/**
 * The `cacheDir` and package of gatsby-plugin-image's `babel-plugin-parse-static-images`, which its
 * onCreateBabelConfig registers via `setBabelPlugin` (for every stage).
 */
export function findStaticImageBabelPlugin(
  stage: string,
): { pluginFile: string; cacheDir: string } | null {
  const stages: Record<string, { plugins?: any[] }> = store.getState().babelrc.stages
  const candidates = [stage, ...Object.keys(stages).filter((s) => s !== stage)]
  for (const s of candidates) {
    const match = (stages[s]?.plugins ?? []).find(
      (p) => typeof p?.name === "string" && BABEL_PLUGIN_RE.test(p.name),
    )
    if (match?.options?.cacheDir)
      return { pluginFile: match.name, cacheDir: match.options.cacheDir }
  }
  return null
}

interface Helpers {
  traverse: (ast: any, visitors: any) => void
  babelParseToAst: (code: string, file: string) => any
  evaluateImageAttributes: (nodePath: any, onError: (prop: string) => void) => Record<string, any>
  hashOptions: (props: Record<string, any>) => string
}

/** gatsby-plugin-image's own parser and helpers, so the hashes match its preprocessSource */
function loadHelpers(pluginFile: string): Helpers {
  const req = createRequire(pluginFile)
  const traverse = req("@babel/traverse")
  return {
    traverse: traverse.default ?? traverse,
    babelParseToAst: req("./node-apis/parser").babelParseToAst,
    ...req("./babel-helpers"),
  }
}

/**
 * Replaces gatsby-plugin-image's `babel-plugin-parse-static-images` (little-gatsby runs no Babel):
 * gives each `<StaticImage>` the image data that the plugin's `preprocessSource` generated during
 * query extraction, as an `__imageData` prop (imported from `.cache/caches/gatsby-plugin-image`),
 * or an `__error` prop that the component shows. Props whose value isn't known at build time are
 * reported like Gatsby does. When the data file is missing (develop: the file changed and query
 * extraction hasn't run yet), `preprocessSource` runs for the file first.
 */
export function staticImagePlugin(options: { pluginFile: string; cacheDir: string }): Plugin {
  const pluginDirs = nodeModulesPluginDirs()
  let helpers: Helpers | undefined
  return {
    name: "little-gatsby:static-image",
    enforce: "pre",
    transform: {
      filter: { id: /\.(m?[jt]sx?|[mc]ts|cjs)(\?|$)/, code: "StaticImage" },
      async handler(code, id) {
        const file = id.split("?")[0]!
        if (!code.includes("gatsby-plugin-image") || !isSourceFile(file, pluginDirs)) return null
        helpers ??= loadHelpers(options.pluginFile)
        const { traverse, babelParseToAst, evaluateImageAttributes, hashOptions } = helpers

        const found: Array<{
          at: number
          hash: string
          props: Record<string, any>
          error?: string
        }> = []
        traverse(babelParseToAst(code, file), {
          JSXOpeningElement(nodePath: any) {
            if (!nodePath.get("name").referencesImport("gatsby-plugin-image", "StaticImage")) return
            const unresolved: string[] = []
            const props = evaluateImageAttributes(nodePath, (prop) => unresolved.push(prop))
            props.filename = slash(file)
            found.push({
              at: nodePath.node.name.end,
              hash: hashOptions(props),
              props,
              error: unresolved.length
                ? `Could not find values for the following props at build time: ${unresolved.join(", ")}`
                : undefined,
            })
          },
        })
        if (!found.length) return null

        const dataFile = (hash: string) => path.join(options.cacheDir, `${hash}.json`)
        if (found.some((f) => !f.props.src || !fs.existsSync(dataFile(f.hash)))) {
          // e.g. a StaticImage changed in develop before query extraction ran preprocessSource
          const contents = await fs.promises.readFile(file, "utf8").catch(() => code)
          await apiRunnerNode("preprocessSource", { filename: file, contents })
        }

        const s = new MagicString(code)
        const imports: string[] = []
        for (const [i, image] of found.entries()) {
          if (image.error) this.warn(`[gatsby-plugin-image] ${image.error}`)
          const json = dataFile(image.hash)
          const hasData = image.props.src !== undefined && fs.existsSync(json)
          let attrs = ""
          if (!hasData) {
            const message = `No data found for image "${image.props.src}"\n${image.error ?? ""}${
              image.props.src === undefined
                ? ""
                : `Could not read image data file "${json}". This may mean that the images in "${file}" were not processed.`
            }`
            this.warn(`[gatsby-plugin-image] ${message}`)
            attrs = ` __error={${JSON.stringify(message)}}`
          } else {
            const name = `__littleGatsbyStaticImage${i}`
            imports.push(`import ${name} from ${JSON.stringify(slash(json))};`)
            if (image.error) attrs += ` __error={${JSON.stringify(image.error)}}`
            attrs += ` __imageData={${name}}`
            this.addWatchFile(json)
          }
          s.appendLeft(image.at, attrs)
        }
        // on the first line (with the first import), so the source map lines stay the same
        if (imports.length) s.prepend(imports.join(""))
        return { code: s.toString(), map: s.generateMap({ hires: "boundary", source: file }) }
      },
    },
  }
}
