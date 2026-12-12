import type { InitOptions } from "i18next"
import type { Plugin } from "vite"

/** The plugin options of gatsby-theme-i18n-react-i18next, unchanged. */
export interface PluginOptions {
  /** the directory of the translation files, relative to the site: `<locales>/<locale>/<namespace>.json` */
  locales: string
  /** passed to i18next's `init`, after the plugin's defaults */
  i18nextOptions?: InitOptions
}

/** The id of the virtual module with the translation files: `<locale>/<namespace>` → JSON. */
export declare const RESOURCES_ID: string

/** A Vite plugin providing the translation files of `dir` as the module RESOURCES_ID. */
export declare function themeI18nReactI18nextResources(dir: string): Plugin

/** The plugin options with the i18next defaults of the original plugin. */
export declare function withDefaults(options: Partial<PluginOptions>): Partial<PluginOptions> & {
  i18nextOptions: InitOptions & { ns: string | readonly string[] }
}
