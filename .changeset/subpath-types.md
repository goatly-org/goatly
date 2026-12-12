---
"goatly": patch
---

`gatsby/utils` has type declarations (`createContentDigest`, `createNodeId`, `slash`), and the subpaths `gatsby/graphql`, `gatsby/node`, `gatsby/reporter`, `gatsby/router` and `gatsby/utils` get their types in TypeScript 5 projects with `moduleResolution: "node"`, which is also the default for `module: "commonjs"`.
