<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/goatly-org/goatly/develop/assets/brand/logo/goatly-wordmark-dark.svg" />
    <img src="https://raw.githubusercontent.com/goatly-org/goatly/develop/assets/brand/logo/goatly-wordmark-light.svg" alt="goatly" height="72" />
  </picture>
</h1>

**Run your existing Gatsby site on Vite, oxc, and React 19.**

goatly is a static site generator that implements the APIs of Gatsby 5 on
[Vite 8](https://vite.dev) and [oxc](https://oxc.rs), without webpack and Babel. You install it under
the name `gatsby`, and your pages, GraphQL queries, `gatsby-*` files, and npm plugins keep working
with few or no changes.

- **API compatibility:** Gatsby 5's Node, SSR, and Browser APIs, GraphQL data layer, and file system routes,
  with the same signatures. npm plugins such as `gatsby-transformer-remark` and `gatsby-plugin-image`
  run unmodified.
- **Build times:** Cold builds of a site with 21,022 pages take 44.2 s on Node.js and 35.7 s on Bun, against
  125.2 s with Gatsby 5.16.1. With nothing changed: 4.3 s and 3.1 s, against 23.6 s.
- **Install size:** An install has 47 packages instead of 1,340.
- **Development:** TypeScript and ES modules in every `gatsby-*` file, React 18 and 19, typed GraphQL
  queries, hot updates without a reload, and Node.js or Bun.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/goatly-org/goatly/develop/docs/images/install-size/install-size-dark.svg" />
  <img src="https://raw.githubusercontent.com/goatly-org/goatly/develop/docs/images/install-size/install-size-light.svg" width="760" alt="A fresh npm install with React 18: Gatsby 5.16.2 installs 1,340 packages, 447 MB, with 56 npm audit vulnerabilities; goatly 0.5.0 installs 47 packages, 58 MB, with 0 vulnerabilities." />
</picture>

How it was measured: [Benchmarks](https://github.com/goatly-org/goatly/blob/develop/docs/benchmarks.md).
How seven real sites build with it: [goatly-monitor](https://goatly-org.github.io/goatly-monitor/).

## Quick start

In an existing Gatsby 5 site, with npm:

```bash
npm pkg set 'overrides.gatsby=$gatsby'                # for the peer dependency of Gatsby plugins
npm install gatsby@npm:goatly react@19 react-dom@19   # or react@18 react-dom@18
npx gatsby develop                                    # or gatsby build, serve, clean, info
```

goatly needs Node.js 22 (≥ 22.22.3), 24 (≥ 24.11.1), or newer, or Bun. The setup with pnpm, Yarn, and
Bun is in [Installation](https://github.com/goatly-org/goatly/blob/develop/docs/installation.md).

goatly generates static sites only. It has no server-side rendering (`getServerData`), Gatsby
Functions, Image CDN, Slices, or component shadowing:
[what is not supported](https://github.com/goatly-org/goatly/blob/develop/docs/compatibility.md#not-supported).

## Documentation

- [Installation](https://github.com/goatly-org/goatly/blob/develop/docs/installation.md)
- [Command line and environment variables](https://github.com/goatly-org/goatly/blob/develop/docs/cli.md)
- [Configuration](https://github.com/goatly-org/goatly/blob/develop/docs/configuration.md)
- [Gatsby compatibility](https://github.com/goatly-org/goatly/blob/develop/docs/compatibility.md):
  the supported APIs, tested plugins, and
  [collection route URLs](https://github.com/goatly-org/goatly/blob/develop/docs/differences.md#collection-route-urls)
- [Links](https://github.com/goatly-org/goatly/blob/develop/docs/links.md)
- [Typed GraphQL](https://github.com/goatly-org/goatly/blob/develop/docs/typed-graphql.md)
- [Client-only routes](https://github.com/goatly-org/goatly/blob/develop/docs/client-only-routes.md)
- [Multiple 404 pages](https://github.com/goatly-org/goatly/blob/develop/docs/not-found-pages.md)
- [View transitions](https://github.com/goatly-org/goatly/blob/develop/docs/view-transitions.md)
- [React Compiler](https://github.com/goatly-org/goatly/blob/develop/docs/react-compiler.md)
- [Logging](https://github.com/goatly-org/goatly/blob/develop/docs/logging.md)
- [Node datastores](https://github.com/goatly-org/goatly/blob/develop/docs/datastores.md)
- [All pages](https://github.com/goatly-org/goatly/blob/develop/docs/README.md)

## Related packages

- [`@goatly/mdx`](https://www.npmjs.com/package/@goatly/mdx): MDX 3, in place of `gatsby-plugin-mdx`
- [`@goatly/image`](https://www.npmjs.com/package/@goatly/image): `gatsby-plugin-image` and
  `gatsby-plugin-sharp` on libvips, without sharp
- [`@goatly/source-filesystem`](https://www.npmjs.com/package/@goatly/source-filesystem):
  `gatsby-source-filesystem` with fewer dependencies
- [`@goatly/adapter-vercel`](https://www.npmjs.com/package/@goatly/adapter-vercel): headers, redirects,
  and client-only routes on Vercel
- [`@goatly/preact`](https://www.npmjs.com/package/@goatly/preact) and
  [`@goatly/redact`](https://www.npmjs.com/package/@goatly/redact): other renderers, for smaller bundles
- [`@goatly/adapter-cloudflare`](https://www.npmjs.com/package/@goatly/adapter-cloudflare): headers,
  redirects, and client-only routes on Cloudflare
- [`@goatly/datastore-sqlite`](https://www.npmjs.com/package/@goatly/datastore-sqlite) and
  [`@goatly/devtools`](https://www.npmjs.com/package/@goatly/devtools): store the nodes in SQLite, and
  look at them in Vite DevTools

## License

MIT. Parts of the type definitions and the API behavior follow Gatsby (MIT, © gatsbyjs). goatly is an
independent project and is not affiliated with Gatsby or Netlify.
