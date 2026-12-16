---
"goatly": patch
---

Compile gatsby-node and gatsby-config files to CommonJS when the nearest `tsconfig.json` sets `module: commonjs` (and the package is not `"type": "module"`), as ts-node did. Named imports of CommonJS packages, such as `import { read } from "gray-matter"`, then work.
