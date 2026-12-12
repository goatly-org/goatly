import type { InitOptions } from "i18next"

/** The plugin options of gatsby-theme-i18n-react-i18next, unchanged. */
export interface PluginOptions {
  /** the directory of the translation files, relative to the site: `<locales>/<locale>/<namespace>.json` */
  locales: string
  /** passed to i18next's `init`, after the defaults below */
  i18nextOptions?: InitOptions
}

export const defaultNamespace = "translation"
export const fallbackLng = "en"

/**
 * The i18next options the original plugin uses: the "translation" namespace, English as the
 * fallback language, synchronous initialisation (the resources are there before the first render,
 * so server rendering and hydration agree; `initImmediate: false`, which i18next 24 renamed to
 * `initAsync`) and no HTML escaping, which React already does.
 */
export function withDefaults(options: Partial<PluginOptions>) {
  const i18nextOptions = options.i18nextOptions ?? {}
  return {
    ...options,
    i18nextOptions: {
      defaultNS: defaultNamespace,
      ns: [defaultNamespace],
      fallbackLng,
      initImmediate: false,
      initAsync: false,
      ...i18nextOptions,
      interpolation: { escapeValue: false, ...i18nextOptions.interpolation },
    } as InitOptions & { ns: string | readonly string[] },
  }
}
