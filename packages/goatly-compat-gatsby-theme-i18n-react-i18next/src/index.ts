// The package is a Gatsby plugin (gatsby-node.js, gatsby-browser.js and gatsby-ssr.js at its
// root). Its Vite plugin is exported for sites that load the translation files the same way
// without the Gatsby plugin.
export { themeI18nReactI18nextResources, RESOURCES_ID } from "./vite-plugin"
export { withDefaults, type PluginOptions } from "./options"
