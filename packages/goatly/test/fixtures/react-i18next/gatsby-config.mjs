// gatsby-plugin-react-i18next as its README sets it up: translations are JSON files that
// gatsby-source-filesystem reads from locales/<language>/<namespace>.json, the plugin turns them
// into Locale nodes, and every page queries the ones of its language with `$language`. The plugin
// copies every page to /de/ in onCreatePage and wraps it in an i18next provider in wrapPageElement.
import path from "node:path"

export default {
  siteMetadata: { siteUrl: "https://example.com" },
  plugins: [
    {
      resolve: "gatsby-source-filesystem",
      options: { path: path.join(import.meta.dirname, "locales"), name: "locale" },
    },
    {
      resolve: "gatsby-plugin-react-i18next",
      options: {
        localeJsonSourceName: "locale",
        languages: ["en", "de"],
        defaultLanguage: "en",
        siteUrl: "https://example.com",
        i18nextOptions: {
          interpolation: { escapeValue: false },
          keySeparator: false,
          nsSeparator: false,
        },
        // a page only in English: no /de/only-english/
        pages: [
          { matchPath: "/:lang?/only-english/", getLanguageFromPath: true, languages: ["en"] },
        ],
      },
    },
  ],
}
