// gatsby-theme-i18n as nodejs.dev used it, with react-i18next: the locales are listed in
// src/i18n/config.json, the theme copies every page to /de/ in onCreatePage and adds the html lang
// attribute and alternate links with react-helmet. In place of gatsby-theme-i18n-react-i18next
// (whose wrapPageElement loads the translation files with a webpack require context), its compat
// package, with the same options, loads src/i18n/locales/<locale>/<namespace>.json.
//
// gatsby-theme-i18n requires mkdirp without declaring it (with Gatsby, npm hoisted it from
// Gatsby's dependencies), so the site installs it.
import path from "node:path"

export default {
  siteMetadata: { siteUrl: "https://example.com" },
  plugins: [
    {
      resolve: "gatsby-theme-i18n",
      options: {
        defaultLang: "en",
        configPath: path.join(import.meta.dirname, "src/i18n/config.json"),
      },
    },
    {
      resolve: "@goatly/compat-gatsby-theme-i18n-react-i18next",
      options: {
        locales: "./src/i18n/locales",
        // "footer" is only in English (German pages fall back to it), "legal/imprint" is a file in
        // a subdirectory, and no file has "news" yet: test/theme-i18n.e2e.test.ts adds one in develop
        i18nextOptions: { ns: ["translation", "about", "footer", "legal/imprint", "news"] },
      },
    },
  ],
}
