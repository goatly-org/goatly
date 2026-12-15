---
"goatly": patch
---

Add Gatsby's built-in `File` and `Directory` GraphQL types to every site, so a plugin's `createResolvers` on `File` (e.g. gatsby-transformer-sharp) no longer warns on a site without File nodes.
