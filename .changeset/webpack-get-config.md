---
"goatly": patch
---

`getConfig()` in `onCreateWebpackConfig` gives the config with the settings of the plugins that ran before, as in Gatsby. So `replaceWebpackConfig(getConfig())` (for example in gatsby-plugin-svgr-svgo) no longer removes the aliases and definitions of other plugins, such as `__MANIFEST_PLUGIN_HAS_LOCALISATION__` of gatsby-plugin-manifest.
