# Installation

How to run an existing Gatsby site on goatly, with npm, pnpm, Yarn, or Bun. What the site may have to
change is in [Gatsby compatibility](compatibility.md).

## Requirements

- Node.js 22 (≥ 22.22.3), 24 (≥ 24.11.1) or newer, or Bun (tested with 1.4)
- React 18 or 19 (`react`, `react-dom`)

## Drop-in (recommended)

Install goatly **as `gatsby`** so that `import { Link } from "gatsby"`, `gatsby/graphql`, types
and the `gatsby` CLI resolve to it:

```json
{
  "dependencies": {
    "gatsby": "npm:goatly@^0.5.0",
    "react": "^19.0.0",
    "react-dom": "^19.0.0"
  },
  "overrides": {
    "gatsby": "$gatsby"
  }
}
```

React 18 works too (`"react": "^18.0.0"`, `"react-dom": "^18.0.0"`).

`overrides` is for npm. Official Gatsby plugins declare a peer dependency on `gatsby@^5`, which
goatly's version (0.5.0) does not satisfy; `"$gatsby"` resolves those peer dependencies to
the `gatsby` of `dependencies`. Without it `npm install` stops with `ERESOLVE`, or, in a site that
has a `package-lock.json`, only warns and writes a lockfile that the next `npm install` and `npm ci`
reject. (`--legacy-peer-deps` works too, but it has to be given on every install or set in
`.npmrc`, and it turns off npm's peer dependency handling for the whole tree.)

pnpm 11 and later fail the install (`ERR_PNPM_IGNORED_BUILDS`) while dependencies with install
scripts are neither allowed nor denied: `msgpackr-extract` (msgpackr's optional native decoder) and
`lmdb` (a dependency of `gatsby-core-utils`, which Gatsby plugins use).
Both install prebuilt binaries as optional dependencies, so their scripts need not run. In
`pnpm-workspace.yaml`:

```yaml
allowBuilds:
  lmdb: false
  msgpackr-extract: false
overrides:
  "gatsby:peer": "*" # the Gatsby plugins' peer dependency (otherwise pnpm warns)
```

(pnpm before 12.17 has no `:peer` overrides: use `peerDependencyRules: { allowAny: [gatsby] }`,
which pnpm 12.28 and later report as deprecated.)

(pnpm 10 only warns; it reads `allowBuilds` from 10.26 on.) Yarn and Bun need neither: Yarn warns
about the peer dependency, Bun skips the install scripts (except sharp's, which it trusts by default).

Sites with gatsby-plugin-sharp or gatsby-plugin-manifest also need `sharp: true` in `allowBuilds`
(pnpm 10 before 10.26: `onlyBuiltDependencies: [sharp]`): the sharp 0.32 they pin downloads its
libvips in its install script. When the script doesn't run, the build fails with `Something went
wrong installing the "sharp" module`. Yarn 4 needs the version in the alias:
`yarn add gatsby@npm:goatly@^0.5.0`.

(pnpm workspaces: `"gatsby": "workspace:goatly@*"`, see [`examples/blog`](../examples/blog).)

Without the alias it also works: install `goatly` and run the `goatly` CLI. Inside the
bundles `gatsby`, `gatsby-link`, `gatsby-script`, `@reach/router` and `@gatsbyjs/reach-router` are
aliased automatically. For Node plugins, `require("gatsby/…")` is redirected by a module resolution hook
(`module.registerHooks` on Node, `Module._resolveFilename` on Bun).
