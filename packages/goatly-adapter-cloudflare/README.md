# @goatly/adapter-cloudflare

An [adapter](../../docs/adapters.md) for sites that [goatly](../goatly) builds and Cloudflare serves,
with Workers or Pages. A build writes `public/_headers` and `public/_redirects`, so that:

- files with a hash in their name are cached for a year. Without the adapter, browsers check each of
  them again on every visit.
- the `headers` of `gatsby-config` and the redirects of `createRedirect` work.
- client-only routes (`matchPath`) get their page with status 200. Without the adapter, they get the
  404 page and status 404 until the browser has loaded the page.

A site without redirects and client-only routes works without the adapter, too.

- [Set it up](#set-it-up)
- [Settings of the Worker](#settings-of-the-worker)
- [Build cache](#build-cache)
- [Redirects and client-only routes](#redirects-and-client-only-routes)
- [Headers](#headers)
- [Your own `_headers` and `_redirects`](#your-own-_headers-and-_redirects)

## Set it up

```bash
npm install @goatly/adapter-cloudflare
```

Builds on Cloudflare use it from then on. To use it in every build, e.g. when you build elsewhere and
run `wrangler deploy`, add it to `gatsby-config`:

```ts
// gatsby-config.ts
import type { GatsbyConfig } from "gatsby"
import cloudflare from "@goatly/adapter-cloudflare"

const config: GatsbyConfig = {
  adapter: cloudflare(),
}

export default config
```

It replaces gatsby-plugin-cloudflare-pages, which doesn't run with it.

## Settings of the Worker

```jsonc
// wrangler.jsonc
{
  "name": "my-site",
  "compatibility_date": "2026-12-01",
  "assets": {
    "directory": "./public",
    "not_found_handling": "404-page",
  },
}
```

- `not_found_handling` serves your 404 page. The configuration that Wrangler creates for a site
  without one lacks it.
- With `trailingSlash: "never"`, add `"html_handling": "drop-trailing-slash"`.
- With `--prefix-paths`, add the `pathPrefix` as `"base_path": "/blog"` (Wrangler 4.148 or later).

The build warns when the file lacks one of them. Pages needs no such file, but has no setting for
the last two.

## Build cache

Turn on the build cache in the settings of the Worker or Pages project. Cloudflare then keeps
`.cache` and `public` between builds, as for Gatsby: it knows the site by the `gatsby` dependency,
the name that goatly is [installed under](../../docs/installation.md).

## Redirects and client-only routes

- **Files win.** Cloudflare follows a redirect also where a page exists. The adapter adds a rule for
  each page and file that a wildcard matches, so that they stay reachable. A redirect with
  `force: true` applies to them, too.
- **Limits.** Cloudflare takes 2,000 redirects, and 100 with wildcards or parameters. The rules for
  pages and files count, two for each page. A redirect or client-only route that needs more is left
  out, and the build warns. Such a client-only route still works in the browser, but with status 404.
- **Not supported:** `conditions`, query parameters in `fromPath`, statuses other than 200, 301, 302,
  303, 307, and 308, and rewrites (status 200) to other hosts. The build warns about them. Paths are
  case-sensitive.
- **404 pages** with a `matchPath`, as i18n plugins create them, get no rule: Cloudflare serves the
  [nearest `404.html`](../../docs/not-found-pages.md), with status 404.

## Headers

- The defaults are those of [all adapters](../../docs/adapters.md#what-an-adapter-does).
- Cloudflare takes 100 rules. The adapter needs a few for the bundles, however many there are, and
  one for each rule of `gatsby-config`. The build warns when some don't fit.
- Cloudflare sends the headers of a path with its 404 responses, too. A missing file in `/assets/`
  or `/static/` may stay in a browser's cache.

## Your own `_headers` and `_redirects`

The files in `static/` keep working. The adapter adds its rules between comments. Your redirects win
over those of the adapter, and it doesn't set a header that your `_headers` file sets for any path.
