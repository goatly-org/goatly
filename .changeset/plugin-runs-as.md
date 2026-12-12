---
"goatly": minor
---

A plugin can run as a Gatsby plugin: with `"goatly": { "runsAs": "gatsby-source-filesystem" }` in its `package.json`, goatly registers it under the Gatsby plugin's name, so its nodes get that plugin's owner and ids, and node types that other plugins create under that name (such as File nodes from `createRemoteFileNode`) are shared with it. goatly stops a build that lists both the Gatsby plugin and a plugin that runs as it (or two plugins that run as it), which would overwrite each other's nodes.
