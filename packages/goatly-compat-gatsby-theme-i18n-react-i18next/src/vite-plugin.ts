import fs from "node:fs"
import path from "node:path"
import type { Plugin } from "vite"

/** The module wrapPageElement imports the translation files from. */
export const RESOURCES_ID = "virtual:goatly-compat-gatsby-theme-i18n-react-i18next/resources"
const RESOLVED_ID = "\0" + RESOURCES_ID

const isDirectory = (file: string) => fs.statSync(file, { throwIfNoEntry: false })?.isDirectory()

/**
 * `<locale>/<namespace>` → file: the JSON files below the locale directories of `dir`, also in
 * subdirectories (namespace `blog/post` is `<locale>/blog/post.json`, as the require context
 * matched it) and through symbolic links.
 */
export function listResources(dir: string): Map<string, string> {
  const files = new Map<string, string>()
  const walk = (current: string, key: string) => {
    for (const name of fs.readdirSync(current).sort()) {
      const file = path.join(current, name)
      if (isDirectory(file)) walk(file, `${key}/${name}`)
      else if (name.endsWith(".json")) files.set(`${key}/${name.slice(0, -5)}`, file)
    }
  }
  if (!isDirectory(dir)) return files
  for (const locale of fs.readdirSync(dir).sort())
    if (isDirectory(path.join(dir, locale))) walk(path.join(dir, locale), locale)
  return files
}

/**
 * The translation files of gatsby-theme-i18n-react-i18next, as one module: an object from
 * `<locale>/<namespace>` to the parsed JSON of `<dir>/<locale>/<namespace>.json`.
 *
 * The original plugin reads them with `require(\`${GATSBY_THEME_I18N_REACT_I18NEXT}/${locale}/${name}.json\`)`
 * in its wrapPageElement, a webpack "require context": webpack bundles every JSON file below the
 * directory and picks one at runtime. Vite and Rolldown leave such a `require` as it is, which works
 * in the server renderer (Node) but throws in the browser, so every page fails to hydrate. This
 * module imports the same files, all of them as webpack does, so they stay in the browser bundle
 * and update with HMR in `gatsby develop`. Adding or removing a file reloads the page.
 */
export function themeI18nReactI18nextResources(dir: string): Plugin {
  const absolute = path.resolve(dir)
  const inDir = (file: string) => {
    const relative = path.relative(absolute, file)
    return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
  }
  return {
    name: "goatly-compat-gatsby-theme-i18n-react-i18next",
    resolveId(id) {
      if (id === RESOURCES_ID) return RESOLVED_ID
    },
    load(id) {
      if (id !== RESOLVED_ID) return
      // (new and removed files: see configureServer; `this.addWatchFile` of the directory would
      // make the dev server's import analysis resolve it like an import)
      const entries = [...listResources(absolute)]
      const imports = entries.map(
        ([, file], i) =>
          // forward slashes: an import specifier, also for Windows paths (C:/...)
          `import r${i} from ${JSON.stringify(file.split(path.sep).join("/"))}`,
      )
      const object = entries.map(([key], i) => `  ${JSON.stringify(key)}: r${i},`)
      return `${imports.join("\n")}\nexport default {\n${object.join("\n")}\n}\n`
    },
    configureServer(server) {
      server.watcher.add(absolute)
      const changed = (file: string) => {
        if (!file.endsWith(".json") || !inDir(path.resolve(file))) return
        for (const env of Object.values(server.environments)) {
          const mod = env.moduleGraph.getModuleById(RESOLVED_ID)
          if (mod) env.moduleGraph.invalidateModule(mod)
        }
        // The server renderer's module runner first: it keeps the modules it evaluated (the old
        // resources) until it hears of a reload, and the browser's reload requests the page at once
        // (rendered with the old translations, the page wouldn't hydrate)
        for (const env of Object.values(server.environments))
          if (env.name !== "client") env.hot.send({ type: "full-reload" })
        server.ws.send({ type: "full-reload" })
      }
      server.watcher.on("add", changed)
      server.watcher.on("unlink", changed)
    },
  }
}
