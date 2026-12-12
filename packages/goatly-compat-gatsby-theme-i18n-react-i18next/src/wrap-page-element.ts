import { createElement, type ReactNode } from "react"
import i18n, { type Resource } from "i18next"
import { I18nextProvider } from "react-i18next"
import resources from "virtual:goatly-compat-gatsby-theme-i18n-react-i18next/resources"
import { withDefaults, type PluginOptions } from "./options"

interface WrapPageElementArgs {
  element: ReactNode
  props: { pageContext: { locale?: string } }
}

/** The languages of i18next's `fallbackLng` that name one (a string or a list of them). */
function fallbackLanguages(fallbackLng: unknown): string[] {
  if (typeof fallbackLng === "string") return [fallbackLng]
  if (Array.isArray(fallbackLng)) return fallbackLng.filter((l) => typeof l === "string")
  return []
}

/**
 * The wrapPageElement of gatsby-theme-i18n-react-i18next, with the translation files from the
 * bundle (see vite-plugin) instead of webpack's require context. As in the original, it
 * initialises i18next's default instance with the namespaces of `i18nextOptions.ns` in the page's
 * locale (the `locale` gatsby-theme-i18n puts into the page context) on every page, so
 * `useTranslation()` from react-i18next and `i18next.t` both translate into it.
 *
 * One difference: the original throws "Cannot find module" when a namespace has no file for the
 * page's locale; here that namespace is left out, and i18next uses the `fallbackLng` language's
 * file (the resources of the fallback languages are passed as well).
 */
export function wrapPageElement({ element, props }: WrapPageElementArgs, options: PluginOptions) {
  const { i18nextOptions } = withDefaults(options)
  const locale = props.pageContext.locale!
  const namespaces = typeof i18nextOptions.ns === "string" ? [i18nextOptions.ns] : i18nextOptions.ns
  const forPage: Resource = {}
  for (const language of new Set([locale, ...fallbackLanguages(i18nextOptions.fallbackLng)])) {
    const forLanguage: Resource[string] = {}
    for (const name of namespaces) {
      const data = resources[`${language}/${name}`]
      if (data) forLanguage[name] = data
    }
    forPage[language] = forLanguage
  }
  // oxlint-disable-next-line import/no-named-as-default-member -- the default instance, as the original
  i18n.init({ lng: locale, resources: forPage, ...i18nextOptions })
  return createElement(I18nextProvider, { i18n }, element)
}
