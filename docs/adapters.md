# Adapters

An adapter sets up the output of a build on a host: headers, redirects, client-only routes, and the
cache between builds. goatly runs the adapters of Gatsby, such as `gatsby-adapter-netlify`.

- [Set it up](#set-it-up)
- [Cloudflare](#cloudflare)
- [What an adapter does](#what-an-adapter-does)
- [What is different from Gatsby](#what-is-different-from-gatsby)
- [Write an adapter](#write-an-adapter)

## Set it up

Install the adapter and call it in `gatsby-config`:

```ts
// gatsby-config.ts
import type { GatsbyConfig } from "gatsby"
import adapter from "gatsby-adapter-netlify"

const config: GatsbyConfig = {
  adapter: adapter(),
  headers: [
    { source: "/*", headers: [{ key: "x-frame-options", value: "SAMEORIGIN" }] },
    { source: "/fonts/*", headers: [{ key: "access-control-allow-origin", value: "*" }] },
  ],
}

export default config
```

On Netlify, a build uses `gatsby-adapter-netlify` without the `adapter` option, too, when it is in
the site's dependencies.

Adapters run in `gatsby build` only.

## Cloudflare

[`@goatly/adapter-cloudflare`](../packages/goatly-adapter-cloudflare) writes the `_headers` and
`_redirects` files for Workers and Pages. A build on Cloudflare uses it without the `adapter` option,
too, when it is in the site's dependencies.

Cloudflare finds out that a site uses Gatsby by the `gatsby` dependency in its `package.json`, which
goatly is [installed as](installation.md). So it proposes the same settings, and its [build
cache](https://developers.cloudflare.com/workers/ci-cd/builds/build-caching/) keeps `.cache` and
`public`, with and without the adapter.

## What an adapter does

- **Headers.** The `headers` of `gatsby-config`, and defaults like Gatsby's: files with a hash in
  their name are cached for a year, pages and page data are checked on every request. When several
  rules match a path, the most specific one wins.
- **Redirects.** Those of `createRedirect`, with fields for the host such as `statusCode`, `force`,
  and `conditions`.
- **Client-only routes.** A page with a `matchPath` is served for all the URLs it matches.
- **Cache.** `.cache` and `public` are restored before the build and stored after it, so
  [incremental builds](architecture-build-pipeline.md#incremental-builds) work on the host.

An adapter can disable plugins that do the same work. `gatsby-adapter-netlify` disables
`gatsby-plugin-netlify` and `gatsby-plugin-netlify-cache`, and the build logs a warning.

The host may keep the cache by itself, as Cloudflare does.

## What is different from Gatsby

- **Static files only.** goatly has no server rendering, deferred pages, or Gatsby Functions:
  `functionsManifest` is always empty. The options for functions have no effect.
- **No Image CDN.** The build resizes the images itself. `remoteFileAllowedUrls` is always empty, and
  the `imageCDN` option of `gatsby-adapter-netlify` logs a warning.
- **No installation during the build.** Gatsby installs the adapter for Netlify from npm when it is
  missing. goatly prints a message instead, and builds without it.
- **Fewer header rules.** Headers for `/*` and `/static/*` stay one rule each. Gatsby repeats them
  for every file.
- **File names stay as they are.** Gatsby adds a trailing slash to the routes of files such as
  `photo.png` or `CNAME`. goatly only does so for pages.

`gatsby-adapter-netlify` renames some files in `public/`, for client-only routes and for
`trailingSlash: "never"`. To look at such a build locally, use `netlify serve` rather than
`gatsby serve`.

## Write an adapter

An adapter is an object with a `name` and an `adapt` function. The types are exported from `gatsby`:

```ts
import fs from "node:fs"
import type { AdapterInit } from "gatsby"

const createAdapter: AdapterInit = () => ({
  name: "gatsby-adapter-my-host",
  cache: {
    // `directories`: .cache and public, relative to the site
    async restore({ directories, reporter }) {},
    async store({ directories, reporter }) {},
  },
  async adapt({ routesManifest, headerRoutes, pathPrefix, trailingSlash, reporter }) {
    const redirects = routesManifest.filter((route) => route.type === "redirect")
    fs.writeFileSync("public/my-host.json", JSON.stringify({ redirects, headers: headerRoutes }))
  },
  config: () => ({ pluginsToDisable: [], supports: { trailingSlash: ["always"] } }),
})

export default createAdapter
```

- `routesManifest` has a route for every page, `page-data.json`, redirect, and other file in
  `public/`, with the most specific path first. A site with 100,000 pages has more than 200,000, which
  take about 2 seconds. They are only collected when the adapter reads `routesManifest` or
  `headerRoutes`.
- `headerRoutes` has the headers by path, for hosts that support wildcards. It is much shorter than
  the headers of all routes.
- `headerRules` has the `headers` of `gatsby-config` as written, with the path prefix and the least
  specific first. In `headerRoutes`, a rule such as `/blog/*` is listed for every file it matches.
  Gatsby doesn't have this field.
- `cache.store` runs before `adapt`, so the next build finds its files where it wrote them.
- An error in `adapt` fails the build. One in `cache` logs a warning.

Gatsby's guide has the details: [Creating an
adapter](https://www.gatsbyjs.com/docs/how-to/previews-deploys-hosting/creating-an-adapter/).
