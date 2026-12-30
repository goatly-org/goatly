# Adapters

An adapter sets up the output of a build on a host: headers, redirects, client-only routes, and the
cache between builds. goatly runs the adapters of Gatsby, such as `gatsby-adapter-netlify`, and has
its own for Cloudflare and Vercel.

- [Set it up](#set-it-up)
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

| Host       | Adapter                                                                                      |
| ---------- | -------------------------------------------------------------------------------------------- |
| Netlify    | [`gatsby-adapter-netlify`](https://www.npmjs.com/package/gatsby-adapter-netlify)             |
| Cloudflare | [`@goatly/adapter-cloudflare`](../packages/goatly-adapter-cloudflare), for Workers and Pages |
| Vercel     | [`@goatly/adapter-vercel`](../packages/goatly-adapter-vercel)                                |

On these hosts, a build uses the adapter without the `adapter` option, too, when it is in the site's
dependencies.

Adapters run in `gatsby build` only.

## What an adapter does

- **Headers.** The `headers` of `gatsby-config`, and defaults like Gatsby's: files with a hash in
  their name are cached for a year, pages and page data are checked on every request. When several
  rules match a path, the most specific one wins.
- **Redirects.** Those of `createRedirect`, with fields for the host such as `statusCode`, `force`,
  and `conditions`.
- **Client-only routes.** A page with a `matchPath` is served for all the URLs it matches.
- **404 pages of sections.** With [`notFoundPages`](not-found-pages.md), `gatsby-adapter-netlify` gets
  a rule for each section, e.g. `/de/*  /de/404.html  404`. Other adapters don't: they find the pages
  in `.cache/not-found-pages.json`.
- **Cache.** `.cache` and `public` are restored before the build and stored after it, so
  [incremental builds](architecture-build-pipeline.md#incremental-builds) work on the host.

An adapter can disable plugins that do the same work. `gatsby-adapter-netlify` disables
`gatsby-plugin-netlify` and `gatsby-plugin-netlify-cache`, and the build logs a warning.

Cloudflare and Vercel keep `.cache` and `public` by themselves, with and without the adapter. They
recognize a Gatsby site by the `gatsby` dependency in its `package.json`, the name that goatly is
[installed under](installation.md).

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
- `headerRules` has the `headers` of `gatsby-config` as written there, with the path prefix, for hosts
  that limit the number of rules. The least specific comes first: when several match a path, the last
  one wins. Only goatly has this field.
- `cache.store` runs before `adapt`, so the next build finds its files where it wrote them.
- An error in `adapt` fails the build. One in `cache` logs a warning.

Gatsby's guide has the details: [Creating an
adapter](https://www.gatsbyjs.com/docs/how-to/previews-deploys-hosting/creating-an-adapter/).
