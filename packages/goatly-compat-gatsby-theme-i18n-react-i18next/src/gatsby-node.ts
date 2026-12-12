import fs from "node:fs"
import path from "node:path"
import type { PluginOptions } from "./options"
import { themeI18nReactI18nextResources } from "./vite-plugin"

interface Args {
  store: { getState(): { program: { directory: string } } }
  reporter: { warn(message: string): void }
}

/** directories warned about (onCreateViteConfig runs for each bundle) */
const warned = new Set<string>()

/** As in the original plugin: `locales` has no default. */
export function onPreInit(_args: Args, options: Partial<PluginOptions>) {
  if (!options.locales)
    throw new Error(
      `Please define the 'locales' option of @goatly/compat-gatsby-theme-i18n-react-i18next (the directory of your translation files, such as "./i18n/react-i18next")`,
    )
}

/**
 * The original plugin passes the directory to its wrapPageElement as a DefinePlugin constant in
 * onCreateWebpackConfig. Here the directory's files become a virtual module of the bundle, which
 * wrapPageElement imports (see vite-plugin). (Without `locales`, onPreInit failed already; develop
 * carries on after it.)
 */
export function onCreateViteConfig(args: Args, options: Partial<PluginOptions>) {
  if (!options.locales) return {}
  const dir = path.resolve(args.store.getState().program.directory, options.locales)
  // the original's require failed with "Cannot find module" naming the path
  if (!fs.existsSync(dir) && !warned.has(dir)) {
    warned.add(dir)
    args.reporter.warn(
      `@goatly/compat-gatsby-theme-i18n-react-i18next: the 'locales' directory ${dir} does not exist, so there are no translations`,
    )
  }
  return { plugins: [themeI18nReactI18nextResources(dir)] }
}
