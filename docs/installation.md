# Installation

How to run an existing Gatsby site on goatly. What the site may have to change is in [Gatsby
compatibility](compatibility.md).

- [Requirements](#requirements)
- [Install goatly as `gatsby`](#install-goatly-as-gatsby)
- [Settings for your package manager](#settings-for-your-package-manager): [npm](#npm),
  [pnpm](#pnpm), [Yarn](#yarn), [Bun](#bun)
- [Install goatly under its own name](#install-goatly-under-its-own-name)

## Requirements

- Node.js 22 (≥ 22.22.3), 24 (≥ 24.11.1), or newer, or Bun (tested with 1.4)
- React 18 or 19 (`react` and `react-dom`)

## Install goatly as `gatsby`

Set the version of `gatsby` in your `package.json` to an alias for goatly:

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

`import { Link } from "gatsby"`, `gatsby/graphql`, the types, and the `gatsby` command are then
goatly's. Your code and your plugins stay as they are. React 18 works, too (`"react": "^18.0.0"`,
`"react-dom": "^18.0.0"`).

Then install and build:

```bash
npm install
npx gatsby build
```

## Settings for your package manager

### npm

`overrides`, as above, is required. Gatsby plugins declare a peer dependency on `gatsby@^5`, which
goatly's version (0.5.0) does not satisfy. `"$gatsby"` resolves those peer dependencies to the
`gatsby` of your `dependencies`.

Without it, `npm install` stops with `ERESOLVE`. In a site that has a `package-lock.json` it only
warns, and writes a lockfile that the next `npm install` and `npm ci` reject. (`--legacy-peer-deps`
works, too, but you have to pass it to every install or set it in `.npmrc`, and it turns off npm's
peer dependency handling for the whole tree.)

### pnpm

Add this to `pnpm-workspace.yaml`:

```yaml
allowBuilds:
  lmdb: false
  msgpackr-extract: false
overrides:
  "gatsby:peer": "*" # the Gatsby plugins' peer dependency (otherwise pnpm warns)
```

pnpm 11 and later fail the install (`ERR_PNPM_IGNORED_BUILDS`) until every dependency with an
install script is allowed or denied. The two here are `msgpackr-extract` (the optional native
decoder of msgpackr) and `lmdb` (a dependency of `gatsby-core-utils`, which Gatsby plugins use).
Both install prebuilt binaries as optional dependencies, so their scripts need not run.

If the site has gatsby-plugin-sharp or gatsby-plugin-manifest, also add `sharp: true` to
`allowBuilds`. The sharp 0.32 that they pin downloads its libvips in its install script. When the
script doesn't run, the build fails with `Something went wrong installing the "sharp" module`.

Older versions of pnpm:

| pnpm            | What is different                                                                                                                   |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| before 12.17    | There are no `:peer` overrides. Use `peerDependencyRules: { allowAny: [gatsby] }`, which pnpm 12.28 and later report as deprecated. |
| 10.26 to 10.x   | Only warns about install scripts.                                                                                                   |
| 10 before 10.26 | Doesn't read `allowBuilds`. For sharp, use `onlyBuiltDependencies: [sharp]`.                                                        |

In a pnpm workspace that contains goatly itself, use `"gatsby": "workspace:goatly@*"`, as in
[`examples/blog`](../examples/blog).

### Yarn

Yarn needs neither setting. It warns about the peer dependency. Yarn 4 needs the version in the
alias:

```bash
yarn add gatsby@npm:goatly@^0.5.0
```

### Bun

Bun needs neither setting. It skips the install scripts, except for sharp's, which it trusts by
default. To run goatly on Bun as well, use `bun --bun gatsby build`.

## Install goatly under its own name

You can also install `goatly` and run the `goatly` command, without the alias:

- In the bundles, `gatsby`, `gatsby-link`, `gatsby-script`, `@reach/router`, and
  `@gatsbyjs/reach-router` are aliased automatically.
- For plugins in Node, a module resolution hook redirects `require("gatsby/…")`
  (`module.registerHooks` on Node, `Module._resolveFilename` on Bun).

The alias is the recommended way, because TypeScript and other tools then find `gatsby`, too.
