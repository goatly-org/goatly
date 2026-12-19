---
"goatly": patch
---

Fix imports by the `paths` and `baseUrl` of the site's `tsconfig.json` (`import Seo from "components/seo"`) in develop: they failed with "Failed to resolve import", while the build resolved them. Vite's `resolve.tsconfigPaths` is now on in develop and in the build, so a path from the tsconfig comes first, as in TypeScript.
