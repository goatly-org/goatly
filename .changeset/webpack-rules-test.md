---
"goatly": patch
---

The rules that the `rules` helper of `onCreateWebpackConfig` makes have Gatsby's `test`. Plugins that look for a rule by it, such as gatsby-plugin-react-svg, no longer stop the build with `Cannot read properties of undefined (reading 'toString')`.
