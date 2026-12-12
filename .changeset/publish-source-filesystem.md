---
"@goatly/source-filesystem": patch
---

Publish `@goatly/source-filesystem` to npm: gatsby-source-filesystem for goatly, with the same `File` and `Directory` nodes, options and helpers (`createFilePath`, `createRemoteFileNode`, `createFileNodeFromBuffer`, `createFileNode`, `loadNodeContent`), and 14 packages installed instead of 107. It runs under gatsby-source-filesystem's name, so File nodes that other plugins create with gatsby-source-filesystem's helpers share its `File` type, and plugins that require gatsby-source-filesystem get its modules. Install it instead of gatsby-source-filesystem, or under that name to keep `resolve: "gatsby-source-filesystem"` and its imports.
