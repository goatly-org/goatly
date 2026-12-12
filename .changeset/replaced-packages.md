---
"goatly": minor
"@goatly/image": patch
---

Plugins can replace other packages for the plugins that require them: a plugin lists them in its package.json (`"goatly": { "replaces": { … } }`), and while it is in gatsby-config, a `require` of a replaced package in Node loads the plugin's module instead, and the replaced package counts as configured for plugins that check for it. `@goatly/image` uses it for gatsby-plugin-sharp, gatsby-plugin-sharp/plugin-options, gatsby-plugin-image and gatsby-plugin-image/graphql-utils, so gatsby-remark-images and gatsby-source-contentful work with it unchanged. `@goatly/image/sharp` adds `stats` (gatsby-remark-images' `disableBgImageOnAlpha`), and `@goatly/image/sharp/plugin-options` is new.
