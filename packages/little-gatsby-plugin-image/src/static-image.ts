import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { MagicString } from "magic-string"
import type { Plugin } from "vite"

const slash = (p: string) => p.replace(/\\/g, "/")

const BABEL_PLUGIN_RE = /(^|[\\/])babel-plugin-parse-static-images(\.js)?$/

/**
 * The `cacheDir` and package of gatsby-plugin-image's `babel-plugin-parse-static-images`, which its
 * onCreateBabelConfig registers via `setBabelPlugin` (for every stage).
 */
export function findStaticImageBabelPlugin(
  state: { babelrc: { stages: Record<string, { plugins?: any[] }> } },
  stage: string,
): { pluginFile: string; cacheDir: string } | null {
  const stages = state.babelrc.stages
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
 * Stands in for gatsby-plugin-image's `babel-plugin-parse-static-images` (little-gatsby runs no Babel):
 * gives each `<StaticImage>` the image data that the plugin's `preprocessSource` generated during
 * query extraction, as an `__imageData` prop (imported from `.cache/caches/gatsby-plugin-image`),
 * or an `__error` prop that the component shows. Props whose value isn't known at build time are
 * reported like Gatsby does. `preprocessSource` runs for each file first (once per contents, shared
 * with query extraction): for files outside src/, and for files that changed in develop.
 */
export function staticImagePlugin(options: {
  pluginFile: string
  cacheDir: string
  /** from little-gatsby's onCreateViteConfig: the files the site's Babel config would compile */
  isSourceFile: (file: string) => boolean
  /** from little-gatsby's onCreateViteConfig: the plugins' preprocessSource (once per contents) */
  preprocessSource: (file: string, contents: string) => Promise<unknown>
}): Plugin {
  // gatsby-plugin-image's own files mention StaticImage too
  const ownDir = `${slash(path.dirname(path.dirname(options.pluginFile)))}/`
  let helpers: Helpers | undefined
  return {
    name: "little-gatsby:static-image",
    enforce: "pre",
    // the plugin rewrites the data files when a source image changes (its watcher, in develop), and
    // Vite's watcher ignores .cache: reload the modules of the changed files
    configureServer(server) {
      fs.mkdirSync(options.cacheDir, { recursive: true })
      const timers = new Map<string, ReturnType<typeof setTimeout>>()
      const watcher = fs.watch(options.cacheDir, (_event, name) => {
        if (!name?.endsWith(".json")) return
        const file = slash(path.join(options.cacheDir, name))
        clearTimeout(timers.get(file))
        timers.set(
          file,
          setTimeout(() => {
            timers.delete(file)
            for (const env of Object.values(server.environments)) {
              for (const mod of env.moduleGraph.getModulesByFile(file) ?? []) {
                env.moduleGraph.invalidateModule(mod)
                if (env.name === "client") void env.reloadModule(mod)
              }
            }
          }, 50),
        )
      })
      // (no httpServer in middleware mode: closed with the Vite server)
      const close = server.close.bind(server)
      server.close = async () => {
        watcher.close()
        for (const timer of timers.values()) clearTimeout(timer)
        timers.clear()
        return close()
      }
    },
    transform: {
      // before little-gatsby's own transforms, which compile the JSX of .js files
      order: "pre",
      filter: { id: /\.(m?[jt]sx?|[mc]ts|cjs)(\?|$)/, code: "StaticImage" },
      async handler(code, id) {
        const file = id.split("?")[0]!
        if (!code.includes("gatsby-plugin-image") || file.startsWith(ownDir)) return null
        if (!options.isSourceFile(file)) return null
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
        // preprocessSource generates the images (and their data files) of each StaticImage. Query
        // extraction runs it for the files under src/, but not for the others (e.g. gatsby-browser
        // files), and in develop a file can change before extraction runs again
        const contents = await fs.promises.readFile(file, "utf8").catch(() => code)
        await options.preprocessSource(file, contents)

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
        // on the first line (with the first import), so the source map lines stay the same; after a
        // hashbang, which must stay first
        const start = code.startsWith("#!") ? code.indexOf("\n") + 1 : 0
        if (imports.length) s.appendLeft(start, imports.join(""))
        return { code: s.toString(), map: s.generateMap({ hires: "boundary", source: file }) }
      },
    },
  }
}
