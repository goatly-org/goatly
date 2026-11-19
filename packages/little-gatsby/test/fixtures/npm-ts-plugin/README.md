A site using `gatsby-plugin-ts-only`, a plugin published with TypeScript sources only (no compiled
JS). `test/npm-ts-plugin.e2e.test.ts` copies both into a temporary directory and installs the plugin
into the site's `node_modules`, as npm would.

This directory has no `package.json` on purpose: it is not a workspace package.
