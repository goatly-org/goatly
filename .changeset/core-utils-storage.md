---
"goatly": minor
---

gatsby-core-utils' remote file database is now kept in goatly's SQLite store everywhere goatly loads it: also in the SSR bundle and, on Bun, where a plugin imports gatsby-core-utils' ES modules. `GOATLY_CORE_UTILS_STORAGE=lmdb` makes gatsby-core-utils use the real lmdb instead, as under Gatsby (Node.js only), and `gatsby info` shows the storage and the lmdb that each copy of gatsby-core-utils gets. The store is also exported as `goatly/compat/core-utils-lmdb.js`, for `@goatly/no-lmdb`, an upcoming stand-in for lmdb that drops it and its native binaries from a site's install.
