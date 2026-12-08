"use strict"
// @goatly/no-lmdb: installed as gatsby-core-utils' "lmdb" by a site's override. open() hands
// gatsby-core-utils' database to goatly's SQLite store; nothing else of lmdb is provided. Nothing
// runs at require time. Contract with goatly: `goatly/compat/core-utils-lmdb.js` exports getLmdb()
// (goatly releases after 0.3.1), or dist/node/compat/core-utils-lmdb.js of goatly 0.1.1 to 0.3.1
// (frozen, published layouts).
const fs = require("node:fs")
const path = require("node:path")
const { createRequire } = require("node:module")

const NAME = "@goatly/no-lmdb"
const HELP = "https://www.npmjs.com/package/@goatly/no-lmdb"
const SHIM = "compat/core-utils-lmdb.js"

function fail(message) {
  const error = new Error(`${NAME}: ${message}\n  See ${HELP}`)
  error.code = "GOATLY_NO_LMDB"
  return error
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    return undefined
  }
}

function realpath(p) {
  try {
    return fs.realpathSync(p)
  } catch {
    return p
  }
}

// Bun installs from npm what it cannot resolve from a directory with no node_modules at or above it
// (auto-install), and goatly is never installed there: such a directory is not looked in on Bun
const isBun = typeof process.versions.bun === "string"
function inNodeModulesTree(dir) {
  for (;;) {
    if (fs.existsSync(path.join(dir, "node_modules"))) return true
    const parent = path.dirname(dir)
    if (parent === dir) return false
    dir = parent
  }
}

let storage
/** goatly's store for gatsby-core-utils, found from the site (__GATSBY.root, cwd) or from here */
function goatlyStorage() {
  if (storage) return storage
  const gatsbyRoot = globalThis.__GATSBY && globalThis.__GATSBY.root
  // (absolute: createRequire takes only absolute paths, and __GATSBY.root can be relative)
  const roots = [
    ...new Set(
      [gatsbyRoot, process.cwd(), realpath(__dirname)]
        .filter(Boolean)
        .map((root) => path.resolve(String(root))),
    ),
  ]
  // 1. the public entry, through the resolver (any layout, Yarn PnP)
  for (const root of roots) {
    if (isBun && !inNodeModulesTree(root)) continue
    const requireFrom = createRequire(path.join(root, "noop.js"))
    for (const name of ["gatsby", "goatly"]) {
      let file
      try {
        file = requireFrom.resolve(`${name}/${SHIM}`)
      } catch {
        continue
      }
      // (<package>/dist/compat/core-utils-lmdb.js)
      const pkg = readJson(path.join(path.dirname(file), "..", "..", "package.json"))
      if (!pkg || pkg.name !== "goatly") continue
      return (storage = requireFrom(file))
    }
  }
  // 2. a node_modules lookup by hand: goatly 0.1.1 to 0.3.1, real Gatsby, a goatly without a store
  for (const root of roots) {
    for (let dir = root; ; dir = path.dirname(dir)) {
      for (const name of ["gatsby", "goatly"]) {
        const pkgDir = realpath(path.join(dir, "node_modules", name))
        const pkg = readJson(path.join(pkgDir, "package.json"))
        if (!pkg) continue
        if (pkg.name !== "goatly")
          throw fail(
            `"${name}" in ${pkgDir} is ${pkg.name} ${pkg.version}, not goatly. Gatsby needs the real lmdb: remove the "lmdb" override from the site's package manager config and reinstall.`,
          )
        // goatly 0.1.1 to 0.3.1: the store's file (not exported; their published layouts are fixed)
        const file = path.join(pkgDir, "dist", "node", "compat", "core-utils-lmdb.js")
        if (fs.existsSync(file)) return (storage = createRequire(file)(file))
        throw fail(
          `goatly ${pkg.version} (${pkgDir}) has no SQLite store for gatsby-core-utils: update goatly.`,
        )
      }
      if (path.dirname(dir) === dir) break
    }
  }
  throw fail(
    `gatsby-core-utils' lmdb is replaced by ${NAME}, which hands its database to goatly's SQLite store, but goatly (installed as "gatsby" or "goatly") cannot be found from ${roots.join(" or ")}. Run this from the site's directory, or remove the "lmdb" override and reinstall.`,
  )
}

function open(pathOrOptions, options) {
  const opts =
    typeof pathOrOptions === "string" ? { ...options, path: pathOrOptions } : pathOrOptions || {}
  if (
    String(process.env.GOATLY_CORE_UTILS_STORAGE || "")
      .trim()
      .toLowerCase() === "lmdb"
  )
    throw fail(
      `GOATLY_CORE_UTILS_STORAGE=lmdb needs the real lmdb, but gatsby-core-utils gets ${NAME} (${realpath(__dirname)}) from the site's "lmdb" override. Remove the override and reinstall (npm: rm -rf node_modules package-lock.json && npm install), or unset GOATLY_CORE_UTILS_STORAGE.`,
    )
  if (typeof opts.path !== "string" || path.basename(opts.path) !== "gatsby-core-utils")
    throw fail(
      `lmdb.open(${JSON.stringify(opts.path)}) was called by a package other than gatsby-core-utils, which needs the real lmdb. The site's "lmdb" override applies to every package: replace lmdb only for gatsby-core-utils (npm and Bun: "overrides": { "gatsby-core-utils": { "lmdb": … } }; pnpm: "gatsby-core-utils>lmdb"; Yarn 4: "gatsby-core-utils/lmdb"; Yarn 1: "**/gatsby-core-utils/lmdb"), then reinstall.`,
    )
  return goatlyStorage().getLmdb().open(opts)
}

module.exports = { open }
Object.defineProperty(module.exports, "__goatlyNoLmdb", { value: 1 })
