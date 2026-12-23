---
"goatly": minor
"@goatly/source-filesystem": minor
---

Remove `typesVersions` from `goatly` and `@goatly/source-filesystem`. TypeScript 7 removed `moduleResolution: "node10"` (also called `"node"`), and only that setting read `typesVersions`. A site that still uses `"node10"` or `"node"` (the TypeScript 5 default for `module: "commonjs"`) no longer gets types for subpaths such as `gatsby/graphql` or `gatsby/node`. Set `"moduleResolution": "bundler"` (with `"module": "preserve"` or `"esnext"`) or `"node16"` in the site's `tsconfig.json`.
