<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/brand/logo/goatly-wordmark-dark.svg" />
  <img src="assets/brand/logo/goatly-wordmark-light.svg" alt="goatly" height="72" />
</picture>

**Run your existing Gatsby site on Vite, oxc, and React 19.**

[![npm version](https://img.shields.io/npm/v/goatly?color=E59E00)](https://www.npmjs.com/package/goatly)
[![CI](https://github.com/goatly-org/goatly/actions/workflows/ci.yml/badge.svg?branch=develop)](https://github.com/goatly-org/goatly/actions/workflows/ci.yml?query=branch%3Adevelop)
[![CodeQL](https://github.com/goatly-org/goatly/actions/workflows/codeql.yml/badge.svg?branch=develop)](https://github.com/goatly-org/goatly/actions/workflows/codeql.yml?query=branch%3Adevelop)
[![Tested on 7 real sites](https://img.shields.io/badge/tested_on-7_real_sites-2ea44f)](https://goatly-org.github.io/goatly-monitor/)
[![First-load JavaScript](https://img.shields.io/endpoint?url=https%3A%2F%2Fgoatlyjs.org%2Fbadges%2Fbundle-size.json)](CONTRIBUTING.md#code-metrics)
[![Node.js versions](https://img.shields.io/node/v/goatly)](docs/installation.md#requirements)
[![MIT license](https://img.shields.io/npm/l/goatly)](LICENSE)

[Website](https://goatlyjs.org) ·
[Documentation](docs/README.md) ·
[Gatsby compatibility](docs/compatibility.md) ·
[Benchmarks](docs/benchmarks.md) ·
[Changelog](packages/goatly/CHANGELOG.md)

</div>

goatly is a static site generator that implements the APIs of Gatsby 5 on
[Vite 8](https://vite.dev) and [oxc](https://oxc.rs), without webpack and Babel. You install it under
the name `gatsby`, and your pages, GraphQL queries, `gatsby-*` files, and npm plugins keep working
with few or no changes.

- **API compatibility:** Gatsby 5's Node, SSR, and Browser APIs, GraphQL data layer, and file system routes,
  with the same signatures. npm plugins such as `gatsby-transformer-remark` and `gatsby-plugin-image`
  run unmodified.
- **Build times:** Cold builds are 2.8× faster than Gatsby's, and builds with nothing changed 5.4×
  ([measured](#performance) on 21,022 pages).
- **Install size:** An install has 47 packages instead of 1,340.
- **Development:** TypeScript and ES modules in every `gatsby-*` file, React 18 and 19, typed GraphQL
  queries, hot updates without a reload, and Node.js or Bun.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/install-size/install-size-dark.svg" />
  <img src="docs/images/install-size/install-size-light.svg" width="760" alt="A fresh npm install with React 18: Gatsby 5.16.2 installs 1,340 packages, 447 MB, with 56 npm audit vulnerabilities; goatly 0.5.0 installs 47 packages, 58 MB, with 0 vulnerabilities." />
</picture>

## Quick start

In an existing Gatsby 5 site, with npm:

```bash
npm pkg set 'overrides.gatsby=$gatsby'                # for the peer dependency of Gatsby plugins
npm install gatsby@npm:goatly react@19 react-dom@19   # or react@18 react-dom@18
npx gatsby develop                                    # or gatsby build, serve, clean, info
```

goatly needs Node.js 22, 24, or newer, or Bun. For pnpm, Yarn, Bun, and the exact versions, see
[Installation](docs/installation.md). For MDX, use [`@goatly/mdx`](packages/goatly-mdx) in place of
`gatsby-plugin-mdx`.

## Performance

A site of 20,000 Markdown posts on a 4-core Linux machine, Gatsby 5.16.1 against goatly 0.4.0 with
its defaults:

| 21,022 pages                | Gatsby 5 | goatly on Node.js |     goatly on Bun |
| --------------------------- | -------: | ----------------: | ----------------: |
| Cold build                  |  125.2 s | **44.2 s** (2.8×) | **35.7 s** (3.5×) |
| Warm build, nothing changed |   23.6 s |  **4.3 s** (5.4×) |  **3.1 s** (7.7×) |
| Warm build, one post edited |   31.0 s |  **7.7 s** (4.0×) |  **6.0 s** (5.1×) |
| Peak memory, cold build     | 4,245 MB |      **1,579 MB** |      **1,592 MB** |

[Benchmarks](docs/benchmarks.md) has the method, sites with more than 100,000 pages, and data from REST
and GraphQL APIs. [The build pipeline](docs/architecture-build-pipeline.md#why-it-is-faster) explains
why it is faster.

## Tested on real sites

[goatly-monitor](https://goatly-org.github.io/goatly-monitor/) builds seven open-source Gatsby sites with
every goatly release and compares the time and the output with Gatsby's. Cold builds with goatly 0.5.0:

| Site                                               |  Pages | Gatsby | goatly | Faster |
| -------------------------------------------------- | -----: | -----: | -----: | -----: |
| [freeCodeCamp](https://www.freecodecamp.org/learn) | 19,533 |  257 s |   30 s |   8.6× |
| [Jenkins plugin site](https://plugins.jenkins.io)  | 10,930 |   97 s |   36 s |   2.7× |
| [PostHog](https://posthog.com)                     |  3,866 |  638 s |  196 s |   3.3× |
| [eBPF](https://ebpf.io)                            |  2,280 |  207 s |  106 s |   1.9× |
| [TypeScript](https://www.typescriptlang.org)       |    384 |  240 s |  132 s |   1.8× |
| [Helsinki Design System](https://hds.hel.fi)       |    275 |   70 s |   10 s |   6.8× |
| [CMS Design System](https://design.cms.gov)        |    133 |   73 s |   12 s |   6.0× |

All seven build. `gatsby develop` passes on five of them, not yet on PostHog and TypeScript. The
[dashboard](https://goatly-org.github.io/goatly-monitor/) also shows the lines that each site had to
change and the pages that differ. The sites are independent projects, with no connection to goatly.

## What is not supported

goatly generates static sites only. A site can't move to it as it is when it needs:

- server-side rendering (`getServerData`); deferred pages (DSG) are built statically
- Gatsby Functions, the Image CDN, or the Slice API
- component shadowing of themes, or Partytown scripts
- plugins that depend on the internals of webpack or Babel

[Gatsby compatibility](docs/compatibility.md) lists every supported API, the tested plugins, and what
to do instead of an unsupported feature.

## Documentation

| Topic                 | Pages                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Get started           | [Installation](docs/installation.md), [Command line and environment variables](docs/cli.md), [Configuration](docs/configuration.md)                                                                                                                                                                                                                                                             |
| Features              | [All features](https://goatlyjs.org/features/), [Links](docs/links.md), [Typed GraphQL](docs/typed-graphql.md), [Client-only routes](docs/client-only-routes.md), [Multiple 404 pages](docs/not-found-pages.md), [View transitions](docs/view-transitions.md), [Adapters](docs/adapters.md), [React Compiler](docs/react-compiler.md), [Logging](docs/logging.md), [DevTools](docs/devtools.md) |
| Operations            | [Node datastores](docs/datastores.md), [Incremental builds in Docker](docs/docker.md)                                                                                                                                                                                                                                                                                                           |
| Compatibility         | [Gatsby compatibility](docs/compatibility.md), [Differences from Gatsby](docs/differences.md), [Compatibility shims](docs/compatibility-shims.md)                                                                                                                                                                                                                                               |
| How it works, and why | [Architecture and decisions](docs/README.md#architecture), [Benchmarks](docs/benchmarks.md)                                                                                                                                                                                                                                                                                                     |

## Packages

| Package                                                            | Version                                                                                                                                      | What it does                                                         |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| [`goatly`](packages/goatly)                                        | [![npm](https://img.shields.io/npm/v/goatly?label=&color=555)](https://www.npmjs.com/package/goatly)                                         | The static site generator and the `gatsby` command                   |
| [`@goatly/mdx`](packages/goatly-mdx)                               | [![npm](https://img.shields.io/npm/v/@goatly/mdx?label=&color=555)](https://www.npmjs.com/package/@goatly/mdx)                               | MDX 3, in place of `gatsby-plugin-mdx`                               |
| [`@goatly/image`](packages/goatly-image)                           | [![npm](https://img.shields.io/npm/v/@goatly/image?label=&color=555)](https://www.npmjs.com/package/@goatly/image)                           | `gatsby-plugin-image` and `gatsby-plugin-sharp` on libvips, no sharp |
| [`@goatly/source-filesystem`](packages/goatly-source-filesystem)   | [![npm](https://img.shields.io/npm/v/@goatly/source-filesystem?label=&color=555)](https://www.npmjs.com/package/@goatly/source-filesystem)   | `gatsby-source-filesystem` with 14 packages instead of 107           |
| [`@goatly/preact`](packages/goatly-preact)                         | [![npm](https://img.shields.io/npm/v/@goatly/preact?label=&color=555)](https://www.npmjs.com/package/@goatly/preact)                         | Renders with Preact, for smaller bundles                             |
| [`@goatly/redact`](packages/goatly-redact)                         | [![npm](https://img.shields.io/npm/v/@goatly/redact?label=&color=555)](https://www.npmjs.com/package/@goatly/redact)                         | Renders with TanStack Redact, for smaller bundles (experimental)     |
| [`@goatly/datastore-sqlite`](packages/goatly-datastore-sqlite)     | [![npm](https://img.shields.io/npm/v/@goatly/datastore-sqlite?label=&color=555)](https://www.npmjs.com/package/@goatly/datastore-sqlite)     | Keeps the nodes in the built-in SQLite                               |
| [`@goatly/adapter-cloudflare`](packages/goatly-adapter-cloudflare) | [![npm](https://img.shields.io/npm/v/@goatly/adapter-cloudflare?label=&color=555)](https://www.npmjs.com/package/@goatly/adapter-cloudflare) | Headers, redirects, and client-only routes on Cloudflare             |
| [`@goatly/adapter-vercel`](packages/goatly-adapter-vercel)         | [![npm](https://img.shields.io/npm/v/@goatly/adapter-vercel?label=&color=555)](https://www.npmjs.com/package/@goatly/adapter-vercel)         | Headers, redirects, and client-only routes on Vercel                 |
| [`@goatly/devtools`](packages/goatly-devtools)                     | [![npm](https://img.shields.io/npm/v/@goatly/devtools?label=&color=555)](https://www.npmjs.com/package/@goatly/devtools)                     | A Vite DevTools panel for the node datastore, and its command line   |

## Quality

[![Lines of core code](https://img.shields.io/endpoint?url=https%3A%2F%2Fgoatlyjs.org%2Fbadges%2Fcore-code.json)](CONTRIBUTING.md#code-metrics)
[![Lines of test code](https://img.shields.io/endpoint?url=https%3A%2F%2Fgoatlyjs.org%2Fbadges%2Ftest-code.json)](CONTRIBUTING.md#code-metrics)
[![Functions with a complexity above 20](https://img.shields.io/endpoint?url=https%3A%2F%2Fgoatlyjs.org%2Fbadges%2Fcomplexity.json)](CONTRIBUTING.md#code-metrics)

- **Tests:** More than 2,000 unit and end-to-end tests. Every push to `develop` runs them on five
  versions of Node.js, with Chromium for the browser tests, and builds the example sites on Bun.
  Windows and macOS runs are started by hand.
- **Checks:** Every pull request runs type checks, a linter that allows no warnings, and CodeQL.
- **Releases:** GitHub Actions builds every npm version and signs its
  [provenance](https://docs.npmjs.com/generating-provenance-statements). There is no npm token, and
  a maintainer approves each release with two-factor authentication.
- **Versions:** goatly is at 0.x: a minor version can have breaking changes. The
  [changelog](packages/goatly/CHANGELOG.md) marks them.

## Contributing

Bug reports, ideas, and pull requests are welcome. The most useful report is a Gatsby 5 site or plugin
that doesn't work on goatly: [open an issue](https://github.com/goatly-org/goatly/issues/new/choose).
[CONTRIBUTING.md](CONTRIBUTING.md) explains the setup, the tests, and the pull request rules.

## License

[MIT](LICENSE). Parts of the type definitions and the API behavior follow
[Gatsby](https://github.com/gatsbyjs/gatsby) (MIT, © gatsbyjs). goatly is an independent project and is
not affiliated with Gatsby or Netlify.
