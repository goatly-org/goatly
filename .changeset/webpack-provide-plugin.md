---
"goatly": patch
---

Translate a webpack `ProvidePlugin` from `onCreateWebpackConfig` to Rolldown's `inject`, instead of reading it as a `DefinePlugin`: `process: "process/browser"` made `process` the expression `process/browser`, which broke SSR and develop. In SSR, Node's own globals (`process`, `Buffer`) stay Node's.
