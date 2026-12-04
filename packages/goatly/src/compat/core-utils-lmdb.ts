/**
 * goatly's SQLite store for gatsby-core-utils, for @goatly/no-lmdb (the releases after 0.2.0 have
 * it). Published versions of @goatly/no-lmdb load this path (`gatsby/compat/core-utils-lmdb.js`
 * under the alias): keep it and its getLmdb export.
 */
export { getLmdb } from "../node/compat/core-utils-lmdb"
